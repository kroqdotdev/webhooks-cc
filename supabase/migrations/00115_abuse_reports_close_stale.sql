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
-- skipped and closed on a later run; an action that waits for this one's lock finds the report
-- resolved and rolls back (ops_act_on_report raises report_not_open).
create or replace function public.abuse_reports_close_stale(
  p_days  integer default 90,
  p_limit integer default 100
)
returns setof public.abuse_reports
language plpgsql
security definer set search_path = ''
as $$
begin
  if p_days is null or p_days < 1 then
    raise exception 'p_days must be at least 1' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'p_limit must be between 1 and 1000' using errcode = '22023';
  end if;
  return query
  with stale as (
    select r.id, r.acted_at, r.endpoint_id, r.endpoint_deleted_at, r.user_id
      from public.abuse_reports r
     where r.status = 'open'
       and r.created_at < now() - make_interval(days => p_days)
       and not exists (select 1 from public.abuse_evidence ev where ev.report_id = r.id)
     order by r.created_at
     limit p_limit
       for update skip locked
  )
  update public.abuse_reports a
     set status = 'resolved',
         outcome = left(
           case
             -- What ops_resolve_endpoint_report() counts as standing.
             when s.acted_at is not null and (
                    (s.endpoint_deleted_at is not null
                     and not exists (select 1 from public.endpoints e
                                      where e.id = s.endpoint_id and e.disabled_at is null))
                 or exists (select 1 from public.endpoints e
                             where e.id = s.endpoint_id and e.disabled_reason = 'abuse')
                 or exists (select 1 from public.users u
                             where u.id = s.user_id and u.suspended_at is not null))
               then 'removed: '
             else 'kept: '
           end || 'closed after ' || p_days || ' days without a decision',
           200),
         resolved_by = null,
         resolved_at = now()
    from stale s
   where a.id = s.id
  returning a.*;
end;
$$;

revoke all on function public.abuse_reports_close_stale(integer, integer) from public, anon, authenticated;
grant execute on function public.abuse_reports_close_stale(integer, integer) to service_role;
