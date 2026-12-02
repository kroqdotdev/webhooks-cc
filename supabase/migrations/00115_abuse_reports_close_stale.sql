-- Reports of abuse that nobody decides close on their own.
--
-- A report stayed open until staff resolved it, so one nobody got to kept
-- its reporter's details, its evidence and its review window for good,
-- although /privacy says a report goes a year after it was made. The web
-- app (lib/abuse/stale.ts) now closes reports still open 90 days after they
-- were made, through abuse_reports_close_stale(), and tells their reporters;
-- it also sends staff one digest a day of reports open longer than 7 days.
--
-- A closed report reads like one staff resolved, by the rule
-- ops_resolve_endpoint_report() applies: "removed" while what staff did
-- about it stands (its endpoint deleted or off after a report, its account
-- suspended), "kept" otherwise, then a note saying no one decided. The
-- existing rules then take over: abuse_reports_evidence_expiry() deletes the
-- evidence of a report closed as "kept" that was never acted on (unless
-- held) and dates the rest, and tunnel-reports-cleanup clears the
-- reporter's details 90 days later and the report a year after it was made.
--
-- A report with evidence kept is never closed this way: deleting or dating
-- evidence is a person's decision, so it stays open, in the daily digest,
-- until staff resolve it.
--
-- ops_daily_runs: one row per job and UTC day, so a once-a-day job runs once
-- however many web processes or restarts there are. Service role only.

create table if not exists public.ops_daily_runs (
  job    text not null check (char_length(job) between 1 and 100),
  day    date not null,
  ran_at timestamptz not null default now(),
  primary key (job, day)
);

alter table public.ops_daily_runs enable row level security;
revoke all on table public.ops_daily_runs from anon, authenticated;

-- Closes up to p_limit reports open longer than p_days days that keep no
-- evidence, oldest first, and returns them. A report a staff action holds is
-- skipped and closed on a later run; an action that waits for this one's
-- lock finds the report resolved and rolls back (ops_act_on_report raises
-- report_not_open).
--
-- Two statements: the first locks the candidates, the second checks for
-- evidence with a snapshot taken after the locks, so a copy that committed
-- meanwhile is seen, and a later copy waits on the lock (its foreign key
-- check) until the report is closed. Such a copy, landing on a report closed
-- here, is dated rather than deleted by abuse-evidence-cleanup below.
create or replace function public.abuse_reports_close_stale(
  p_days  integer default 90,
  p_limit integer default 100
)
returns setof public.abuse_reports
language plpgsql
security definer set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  if p_days is null or p_days < 1 then
    raise exception 'p_days must be at least 1' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'p_limit must be between 1 and 1000' using errcode = '22023';
  end if;
  select array_agg(c.id) into v_ids
    from (select r.id
            from public.abuse_reports r
           where r.status = 'open'
             and r.created_at < now() - make_interval(days => p_days)
             and not exists (select 1 from public.abuse_evidence ev where ev.report_id = r.id)
           order by r.created_at
           limit p_limit
             for update skip locked) c;
  if v_ids is null then
    return;
  end if;
  return query
  update public.abuse_reports a
     set status = 'resolved',
         outcome = left(
           case
             -- What ops_resolve_endpoint_report() counts as standing.
             when a.acted_at is not null and (
                    (a.endpoint_deleted_at is not null
                     and not exists (select 1 from public.endpoints e
                                      where e.id = a.endpoint_id and e.disabled_at is null))
                 or exists (select 1 from public.endpoints e
                             where e.id = a.endpoint_id and e.disabled_reason = 'abuse')
                 or exists (select 1 from public.users u
                             where u.id = a.user_id and u.suspended_at is not null))
               then 'removed: '
             else 'kept: '
           end || 'closed after ' || p_days || ' days without a decision',
           200),
         resolved_by = null,
         resolved_at = now()
   where a.id = any(v_ids)
     and a.status = 'open'
     and not exists (select 1 from public.abuse_evidence ev where ev.report_id = a.id)
  returning a.*;
end;
$$;

revoke all on function public.abuse_reports_close_stale(integer, integer) from public, anon, authenticated;
grant execute on function public.abuse_reports_close_stale(integer, integer) to service_role;

-- 00114's evidence cleanup, except that a copy landing just after a report
-- closed here (no one decided anything) is dated like the rest, never
-- deleted.
select cron.unschedule(jobid) from cron.job where jobname = 'abuse-evidence-cleanup';
select cron.schedule(
  'abuse-evidence-cleanup',
  '47 4 * * *',
  $$delete from public.abuse_evidence e
     where e.expires_at < now() and not e.legal_hold;
    -- A copy that landed just after its report's resolution: as the
    -- resolution would have treated it.
    delete from public.abuse_evidence e
     using public.abuse_reports r
     where r.id = e.report_id and e.expires_at is null and not e.legal_hold
       and r.status = 'resolved' and r.acted_at is null
       and coalesce(r.outcome, '') like 'kept%'
       and not (r.resolved_by is null
                and coalesce(r.outcome, '') like 'kept: closed after % days without a decision');
    update public.abuse_evidence e
       set expires_at = coalesce(r.resolved_at, now()) + interval '365 days'
      from public.abuse_reports r
     where r.id = e.report_id and e.expires_at is null and r.status = 'resolved'$$
);
