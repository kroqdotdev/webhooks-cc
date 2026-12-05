-- A report's turn-on, logged in the same transaction; the child sexual
-- abuse hold read in the order changes were made; and the timeout-end
-- notice withheld while that hold stands.
--
-- 1. The report route turned the endpoint back on (ops_set_endpoint_disabled)
-- and wrote the moderation log row afterwards, best effort. A turn-on with
-- no log row leaves the report's turn_off as the last word on the endpoint:
-- once the endpoint is deleted, ops_child_abuse_hold() reads that takedown
-- as never undone, and when the report was about child sexual abuse every
-- later statement to the owner is held back for good. This function turns
-- the endpoint on, clears a failed delete's mark on the report and writes
-- the log row together, so either all of it happens or none of it.
--
-- Answers:
--   {status: 'not_found'}                      no such endpoint report
--   {status: 'no_endpoint'}                    the endpoint is gone
--   {status: 'unchanged', disabled_reason, deleting}
--                                              nothing a report turned off
--                                              to turn on (off for another
--                                              reason, or on), or a delete
--                                              under way holds it off
--   {status: 'ok', log_id, held_by_suspension} turned on, or left off only
--                                              for the account's suspension
--
-- Locks follow ops_act_on_report(): the account and the endpoint (inside
-- ops_set_endpoint_disabled), then the report, so the two never deadlock.
-- Re-runnable; service role only.

create or replace function public.ops_turn_on_for_report(
  p_report_id uuid,
  p_staff_id  uuid,
  p_reason    text default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report   public.abuse_reports%rowtype;
  v_endpoint record;
  v_log      bigint;
begin
  select * into v_report from public.abuse_reports
   where id = p_report_id and target = 'endpoint';
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_report.endpoint_id is null then
    return jsonb_build_object('status', 'no_endpoint');
  end if;

  if not public.ops_set_endpoint_disabled(v_report.endpoint_id, false, 'abuse') then
    select e.disabled_reason into v_endpoint
      from public.endpoints e where e.id = v_report.endpoint_id;
    if not found then
      return jsonb_build_object('status', 'no_endpoint');
    end if;
    return jsonb_build_object(
      'status', 'unchanged',
      'disabled_reason', v_endpoint.disabled_reason,
      'deleting', exists (select 1 from public.endpoint_deletions d
                           where d.endpoint_id = v_report.endpoint_id
                             and d.failed_at is null
                             and d.started_at > now() - interval '30 minutes'));
  end if;

  select e.id, e.user_id, e.slug, e.disabled_reason into v_endpoint
    from public.endpoints e where e.id = v_report.endpoint_id;

  -- A delete that failed partway no longer stands once its endpoint is on.
  update public.abuse_reports
     set endpoint_deleted_at = null
   where id = p_report_id and endpoint_deleted_at is not null;

  insert into public.moderation_actions
    (user_id, endpoint_id, slug, action, category, reason, report_id, staff_id, owner_emailed)
  values (v_endpoint.user_id, v_endpoint.id, v_endpoint.slug, 'turn_on', null,
          left(coalesce(p_reason, 'Turned back on from the report.'), 2000),
          v_report.id, p_staff_id, false)
  returning id into v_log;

  return jsonb_build_object(
    'status', 'ok',
    'log_id', v_log,
    'held_by_suspension', v_endpoint.disabled_reason is not distinct from 'suspended');
end;
$$;

revoke all on function public.ops_turn_on_for_report(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.ops_turn_on_for_report(uuid, uuid, text) to service_role;

-- 2. Which takedown of an endpoint came last, by log row id rather than by
-- created_at. created_at is its transaction's start, so a turn-on whose
-- transaction began first but took the endpoint's lock after a turn-off
-- was logged as earlier than the turn-off it undid. Every turn_off and
-- turn_on row the database functions write is inserted while their
-- transaction holds the endpoint's row lock (ops_set_endpoint_disabled()
-- updates or locks the row first), and the id is drawn at the insert, so
-- ids follow the order in which the endpoint changed. The one row written
-- apart is the turn_off a failed staff delete leaves (the web app logs it
-- after the delete's mark is cleared), which a turn-on made in those few
-- milliseconds would precede. Otherwise as in 00116.
create or replace function public.ops_child_abuse_hold(
  p_user_id     uuid,
  p_endpoint_id uuid default null
)
returns boolean
language sql
stable
security definer set search_path = ''
as $$
  select exists (select 1 from public.account_suspensions s
                  where s.user_id = p_user_id and s.category = 'csam')
      or exists (select 1 from public.abuse_reports r
                  where (r.user_id = p_user_id or r.endpoint_id = p_endpoint_id)
                    and r.kind = 'csam'
                    and (r.status = 'open' or coalesce(r.outcome, '') like 'removed%'))
      or exists (select 1 from public.moderation_actions m
                  where m.user_id = p_user_id and m.action = 'delete_endpoint'
                    and m.category = 'csam')
      -- A takedown for it whose endpoint is gone (its row's endpoint_id set
      -- null by the delete) and was not turned back on before it went.
      or exists (select 1 from public.moderation_actions m
                  where m.user_id = p_user_id and m.endpoint_id is null
                    and m.action = 'turn_off' and m.category = 'csam'
                    and not exists (select 1 from public.moderation_actions n
                                     where n.user_id = p_user_id and n.slug = m.slug
                                       and n.action = 'turn_on'
                                       and n.id > m.id))
      or exists (select 1 from public.endpoints e
                  cross join lateral (
                    select m.category from public.moderation_actions m
                     where m.endpoint_id = e.id and m.action = 'turn_off'
                       and m.created_at >= e.disabled_at
                     order by m.id desc
                     limit 1) t
                  where (e.user_id = p_user_id or e.id = p_endpoint_id)
                    and e.disabled_reason = 'staff' and t.category = 'csam')
$$;

revoke all on function public.ops_child_abuse_hold(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_child_abuse_hold(uuid, uuid) to service_role;

-- The Moderation page's takedown in force, by the same order. Otherwise as
-- in 00116.
create or replace function public.ops_moderation_current(
  p_user_ids     uuid[],
  p_endpoint_ids uuid[]
)
returns table (
  user_id       uuid,
  endpoint_id   uuid,
  log_id        bigint,
  report_id     uuid,
  endpoints_off integer
)
language sql
stable
security definer set search_path = ''
as $$
  select u.id, null::uuid,
         a.log_id,
         case when a.user_id is not null then a.report_id
         else (select r.id from public.abuse_reports r
                where r.user_id = u.id and r.target = 'endpoint' and r.acted_at is not null
                order by r.created_at desc, r.id desc
                limit 1)
         end,
         (select count(*) from public.endpoints x
           where x.user_id = u.id and x.disabled_reason = 'suspended')::integer
    from unnest(coalesce(p_user_ids, '{}')) u(id)
    left join public.account_suspensions a on a.user_id = u.id
  union all
  select null::uuid, e.id,
         (select m.id from public.moderation_actions m
           where m.endpoint_id = e.id and m.action = 'turn_off'
             and (m.report_id is null) = (e.disabled_reason = 'staff')
             and m.created_at >= e.disabled_at
           order by m.id desc
           limit 1),
         case when e.disabled_reason = 'abuse' then
           (select r.id from public.abuse_reports r
             where r.endpoint_id = e.id and r.acted_at is not null
             order by r.created_at desc, r.id desc
             limit 1)
         end,
         null::integer
    from public.endpoints e
   where e.id = any(coalesce(p_endpoint_ids, '{}'))
$$;

revoke all on function public.ops_moderation_current(uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ops_moderation_current(uuid[], uuid[]) to service_role;

-- 3. The "access is back" email at a timeout's end is withheld, for good,
-- when the timeout was for child sexual abuse or ops_child_abuse_hold()
-- stands on the account or any of its endpoints when the timeout ends,
-- whatever the timeout's own category: the person is never told of a
-- restriction for it, nor of what follows from it. The job records that at
-- the end (notice_withheld), and ops_start_timeout_notice() settles such a
-- notice as not emailed, as it does one whose hold began since. The notice
-- is still claimed, since the same pass sets GoTrue's ban to match.
alter table public.moderation_actions
  add column if not exists notice_withheld boolean not null default false;

create or replace function public.ops_end_timeouts(p_limit integer default 200)
returns setof uuid
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user     record;
  v_category text;
begin
  for v_user in
    select u.id, u.suspended_until
      from public.users u
     where u.suspended_until <= now()
       -- A ban has no end; one written by hand beside a timeout is left to staff.
       and not exists (select 1 from public.banned_emails b where b.user_id = u.id)
     order by u.suspended_until
     limit greatest(1, least(coalesce(p_limit, 200), 1000))
     for no key update skip locked
  loop
    -- The category of the timeout that ended: read in its own statement
    -- once the account is locked, so a change committed meanwhile is seen.
    select a.category into v_category
      from public.account_suspensions a where a.user_id = v_user.id;
    perform public.ops_set_account_suspended(v_user.id, false);
    insert into public.moderation_actions
      (user_id, action, category, until, owner_emailed, notice_withheld)
    values (v_user.id, 'timeout_ended', v_category, v_user.suspended_until, null,
            v_category is not distinct from 'csam'
              or public.ops_child_abuse_hold(v_user.id));
    return next v_user.id;
  end loop;
end;
$$;

revoke all on function public.ops_end_timeouts(integer) from public, anon, authenticated;
grant execute on function public.ops_end_timeouts(integer) to service_role;

-- Starts sending a claimed timeout-end notice: 'ok' once notice_sending_at
-- is set under the claim (p_claimed_until), 'suspended' when the account is
-- suspended again, 'held' when the notice is withheld (above), which it
-- settles as not emailed under the claim, 'gone' when the account is
-- deleted, 'lost' when the claim is no longer this process's. The account
-- is read under a share lock, which a suspension's lock waits for and which
-- waits for a suspension under way, so a suspension either comes first (and
-- no notice starts) or after the notice started.
create or replace function public.ops_start_timeout_notice(p_id bigint, p_claimed_until timestamptz)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  v_notice    record;
  v_suspended timestamptz;
begin
  select m.user_id, m.category, m.notice_withheld into v_notice
    from public.moderation_actions m where m.id = p_id;
  if not found then
    return 'lost';
  end if;
  if v_notice.user_id is null then
    return 'gone';
  end if;
  select u.suspended_at into v_suspended
    from public.users u where u.id = v_notice.user_id for share;
  if not found then
    return 'gone';
  end if;
  if v_suspended is not null then
    return 'suspended';
  end if;
  if v_notice.notice_withheld
     or v_notice.category is not distinct from 'csam'
     or public.ops_child_abuse_hold(v_notice.user_id) then
    update public.moderation_actions
       set owner_emailed = false
     where id = p_id
       and notice_claimed_until = p_claimed_until
       and owner_emailed is null
       and notice_sending_at is null;
    if not found then
      return 'lost';
    end if;
    return 'held';
  end if;
  update public.moderation_actions
     set notice_sending_at = now()
   where id = p_id
     and notice_claimed_until = p_claimed_until
     and owner_emailed is null
     and notice_sending_at is null;
  if not found then
    return 'lost';
  end if;
  return 'ok';
end;
$$;

revoke all on function public.ops_start_timeout_notice(bigint, timestamptz) from public, anon, authenticated;
grant execute on function public.ops_start_timeout_notice(bigint, timestamptz) to service_role;

notify pgrst, 'reload schema';
