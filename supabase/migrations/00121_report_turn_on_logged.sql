-- A report's turn-on, logged in the same transaction; the child sexual
-- abuse hold read from lock-ordered state, never timestamps; the
-- timeout-end notice withheld while that hold stands; and a report that
-- took no action resolved as removed only while its endpoint is gone or off.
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

-- The state the hold reads (section 2), added first because SQL function
-- bodies are checked when they are created.
--
-- endpoints.disabled_log_id: the moderation_actions row of the takedown in
-- force while the endpoint is off for 'staff' or 'abuse', null otherwise
-- (off for its account's suspension, or off for a delete under way that
-- turned it off and wrote no row yet). Not a foreign key: the log outlives
-- or is cleaned up apart from the endpoint, and readers join it.
alter table public.endpoints add column if not exists disabled_log_id bigint;

-- What a delete is for, recorded as it begins: the category, staff's
-- reason and staff member of a staff delete (null for a report's, whose
-- report says), and whether beginning it turned the endpoint off, so a
-- failed delete logs the takedown it leaves (ops_fail_endpoint_delete())
-- and a successful one logs itself (ops_finish_endpoint_delete()). The
-- category stays after a failure until the endpoint is turned back on.
alter table public.endpoint_deletions
  add column if not exists category   text check (category is null or char_length(category) <= 32),
  add column if not exists note       text check (note is null or char_length(note) <= 2000),
  add column if not exists staff_id   uuid,
  add column if not exists turned_off boolean not null default false,
  -- Whether the latest try is a staff delete (it named a category): a
  -- staff delete logs itself, and so does a report's that inherited child
  -- sexual abuse from one (ops_finish_endpoint_delete()), never another
  -- category.
  add column if not exists staff_delete boolean not null default false,
  -- Which try this is, new with each begin and returned by it: finishing
  -- or failing names it, so a try that stalled past 30 minutes, after
  -- which another may begin, cannot finish or fail the one that followed.
  add column if not exists attempt uuid not null default gen_random_uuid();

-- 2. Which takedown of an endpoint is in force, and whether a turn-on
-- undid one, read from lock-ordered state rather than created_at, which is
-- its transaction's start: a turn-on that began first but took the
-- endpoint's lock after a turn-off was logged as earlier than the takedown
-- it undid, and a staff takedown that began before a suspension but took
-- over the endpoint after it was logged as earlier than the disabled_at the
-- suspension set. Every turn_off and turn_on row is inserted while its
-- transaction holds the endpoint's row lock (ops_set_endpoint_disabled()
-- updates or locks the row first; a failed staff delete's turn_off is
-- written by ops_fail_endpoint_delete() under the same lock, section 4),
-- and the id is drawn at the insert, so ids follow the order in which the
-- endpoint changed. The takedown in force is the row endpoints.disabled_log_id
-- names, set by a trigger as each turn_off row is written (section 4).
--
-- Held, as in 00116, while the account is suspended for it, while a report
-- of it about the account or the endpoint is open or was resolved as
-- removed, once an endpoint of the account was deleted for it, once an
-- endpoint taken down for it is gone without a later turn-on, and while an
-- endpoint of the account (or p_endpoint_id) is off under a staff takedown
-- made for it; and now also from the moment a staff delete for it begins
-- (its endpoint_deletions row) until it succeeds, which logs the delete in
-- the same transaction (ops_finish_endpoint_delete()), or fails and the
-- endpoint it left off is turned back on.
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
      -- Off under a staff takedown made for it.
      or exists (select 1 from public.endpoints e
                  join public.moderation_actions m on m.id = e.disabled_log_id
                  where (e.user_id = p_user_id or e.id = p_endpoint_id)
                    and e.disabled_reason = 'staff' and m.category = 'csam')
      -- A staff delete for it under way, or failed while the endpoint it
      -- left off is still off (turning it back on clears the category).
      or exists (select 1 from public.endpoint_deletions d
                  join public.endpoints e on e.id = d.endpoint_id
                  where (e.user_id = p_user_id or e.id = p_endpoint_id)
                    and d.category = 'csam'
                    and (d.failed_at is null or e.disabled_at is not null))
$$;

revoke all on function public.ops_child_abuse_hold(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_child_abuse_hold(uuid, uuid) to service_role;

-- The Moderation page's takedown in force, by the same state. Otherwise as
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
           where m.id = e.disabled_log_id
             and e.disabled_reason in ('staff', 'abuse')
             and (m.report_id is null) = (e.disabled_reason = 'staff')),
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

-- Claims timeout-end notices as in 00116, optionally only those of the
-- accounts in p_user_ids, so an integration suite's notifier pass never
-- takes another suite's notices. The web app passes none. The old
-- signature is dropped and the new one made in one transaction.
begin;
drop function if exists public.ops_claim_timeout_notices(integer, integer);
create or replace function public.ops_claim_timeout_notices(
  p_limit         integer default 50,
  p_claim_seconds integer default 300,
  p_user_ids      uuid[]  default null
)
returns table (id bigint, user_id uuid, category text, sending_at timestamptz,
               claimed_until timestamptz)
language sql
security definer set search_path = ''
as $$
  with stale as (
    update public.moderation_actions s
       set owner_emailed = false, notice_claimed_until = null
     where s.owner_emailed is null
       and s.action = 'timeout_ended'
       and s.created_at < now() - interval '2 days'
       and (s.notice_claimed_until is null or s.notice_claimed_until < now())
  )
  update public.moderation_actions m
     set notice_claimed_until = now() + make_interval(secs => greatest(p_claim_seconds, 30))
   where m.id in (
     select c.id from public.moderation_actions c
      where c.owner_emailed is null
        and c.action = 'timeout_ended'
        and c.created_at >= now() - interval '2 days'
        and (c.notice_claimed_until is null or c.notice_claimed_until < now())
        and (p_user_ids is null or c.user_id = any(p_user_ids))
      order by c.created_at
      limit greatest(1, least(coalesce(p_limit, 50), 200))
        for update skip locked)
  returning m.id, m.user_id, m.category, m.notice_sending_at, m.notice_claimed_until
$$;

revoke all on function public.ops_claim_timeout_notices(integer, integer, uuid[]) from public, anon, authenticated;
grant execute on function public.ops_claim_timeout_notices(integer, integer, uuid[]) to service_role;
commit;

-- Starts sending a claimed timeout-end notice: 'ok' once notice_sending_at
-- is set under the claim (p_claimed_until), 'suspended' when the account is
-- suspended again, 'held' when the notice is withheld (above), which it
-- settles as not emailed under the claim, 'gone' when the account is
-- deleted, 'lost' when the claim is no longer this process's. The account
-- is read under a share lock, which a suspension's lock waits for and which
-- waits for a suspension under way, so a suspension either comes first (and
-- no notice starts) or after the notice started. Turning an endpoint off and
-- beginning a delete lock the account's row in a mode that conflicts with it
-- too (section 4), so a takedown or delete for child sexual abuse either
-- comes first (and the hold withholds the notice) or after it started.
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

-- 4. Keeping that state, every write of it under the endpoint's row lock.

-- Each turn_off row names itself on its endpoint as the takedown in force.
-- Every turn_off is written right after its transaction turned the endpoint
-- off under the row lock it still holds, so the last one written is the one
-- in force. Only an endpoint still off for a takedown of that kind takes it.
create or replace function public.moderation_actions_mark_takedown()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  update public.endpoints
     set disabled_log_id = new.id
   where id = new.endpoint_id
     and disabled_reason in ('staff', 'abuse')
     -- A report's takedown is logged with its report, staff's without.
     and (disabled_reason = 'abuse') = (new.report_id is not null);
  return null;
end;
$$;

revoke all on function public.moderation_actions_mark_takedown() from public, anon, authenticated;

drop trigger if exists moderation_actions_mark_takedown on public.moderation_actions;
create trigger moderation_actions_mark_takedown
  after insert on public.moderation_actions
  for each row
  when (new.action = 'turn_off' and new.endpoint_id is not null)
  execute function public.moderation_actions_mark_takedown();

-- Turning off locks the account's row first (as turning on does), and
-- turning off or on clears the takedown in force (the turn_off row that
-- follows a takedown names itself, above), and turning on marks a delete
-- left behind by a process that stopped (over 30 minutes old, which no
-- longer holds it off) as failed and clears a failed delete's category, so
-- neither holds anything once the endpoint is back on. Otherwise as in
-- 00116.
create or replace function public.ops_set_endpoint_disabled(
  p_endpoint_id uuid,
  p_disabled    boolean,
  p_reason      text default 'abuse'
)
returns boolean
language plpgsql
security definer set search_path = ''
as $$
begin
  if p_reason not in ('abuse', 'staff', 'suspended') then
    raise exception 'invalid reason: %', p_reason using errcode = '22023';
  end if;
  if p_disabled then
    -- The account's row first, in a mode that waits for a timeout notice
    -- being started under its share lock (ops_start_timeout_notice()), so a
    -- takedown that brings on the child sexual abuse hold comes either
    -- before the notice reads the hold or after it started.
    perform 1 from public.users
     where id = (select user_id from public.endpoints where id = p_endpoint_id)
       for no key update;
    update public.endpoints
       set disabled_at = coalesce(disabled_at, now()), disabled_reason = p_reason,
           disabled_log_id = null
     where id = p_endpoint_id
       and (disabled_at is null
            or (p_reason in ('abuse', 'staff') and disabled_reason = 'suspended'));
    if not found then
      return false;
    end if;
    update public.email_deliveries
       set status = 'skipped',
           last_error = 'The endpoint was turned off.',
           finished_at = now(),
           locked_until = null
     where endpoint_id = p_endpoint_id and status = 'pending';
    update public.request_parses
       set deliver = false
     where endpoint_id = p_endpoint_id and status = 'pending' and deliver;
    return true;
  end if;
  -- Back on, unless its account is suspended now: then it stays off with the
  -- suspension's reason, so lifting the suspension is what turns it on. The
  -- account's row is locked first, as suspending locks it, so a suspension
  -- made at the same moment cannot pass over an endpoint this turns on.
  perform 1 from public.users
   where id = (select user_id from public.endpoints where id = p_endpoint_id)
     for share;
  -- Then the endpoint's, as a delete takes it before it begins: a delete
  -- under way (endpoint_deletions) keeps it off.
  perform 1 from public.endpoints where id = p_endpoint_id for no key update;
  if exists (select 1 from public.endpoint_deletions d
              where d.endpoint_id = p_endpoint_id
                and d.failed_at is null
                and d.started_at > now() - interval '30 minutes') then
    return false;
  end if;
  update public.endpoints e
     set disabled_at = case when u.suspended_at is null then null else e.disabled_at end,
         disabled_reason = case when u.suspended_at is null then null else 'suspended' end,
         disabled_log_id = null
    from (select ep.id, us.suspended_at
            from public.endpoints ep
            left join public.users us on us.id = ep.user_id
           where ep.id = p_endpoint_id) u
   where e.id = u.id and e.disabled_reason = p_reason
     and not (p_reason = 'suspended' and u.suspended_at is not null);
  if not found then
    return false;
  end if;
  update public.endpoint_deletions
     set failed_at = coalesce(failed_at, now()), category = null
   where endpoint_id = p_endpoint_id
     and (failed_at is null or category is not null);
  return true;
end;
$$;

revoke all on function public.ops_set_endpoint_disabled(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.ops_set_endpoint_disabled(uuid, boolean, text) to service_role;

-- Begins a delete as in 00116, and records what it is for: a staff delete
-- passes its category, reason and staff member (p_category, p_note,
-- p_staff_id), so a delete for child sexual abuse holds statements back from
-- the moment it begins and a failed one logs the takedown it leaves. Each
-- try gets a new attempt id, returned as `attempt`, which finishing or
-- failing it must name. The account's row is locked first, as turning off
-- locks it, so a delete waits for a timeout notice being started.
-- The old signature is dropped and the new one made in one transaction, so
-- a stopped run never leaves deletes without either.
begin;
drop function if exists public.ops_begin_endpoint_delete(uuid, text);
create or replace function public.ops_begin_endpoint_delete(
  p_endpoint_id uuid,
  p_reason      text,
  p_category    text default null,
  p_note        text default null,
  p_staff_id    uuid default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report  uuid;
  v_off     boolean;
  v_attempt uuid := gen_random_uuid();
begin
  if p_reason not in ('abuse', 'staff') then
    raise exception 'invalid reason: %', p_reason using errcode = '22023';
  end if;
  perform 1 from public.users
   where id = (select user_id from public.endpoints where id = p_endpoint_id)
     for no key update;
  perform 1 from public.endpoints where id = p_endpoint_id for no key update;
  if not found then
    return jsonb_build_object('status', 'gone');
  end if;
  if exists (select 1 from public.endpoint_deletions d
              where d.endpoint_id = p_endpoint_id and d.failed_at is null
                and d.started_at > now() - interval '30 minutes') then
    return jsonb_build_object('status', 'busy');
  end if;
  v_off := public.ops_set_endpoint_disabled(p_endpoint_id, true, p_reason);
  insert into public.endpoint_deletions
    (endpoint_id, category, note, staff_id, turned_off, staff_delete, attempt)
  values (p_endpoint_id, left(p_category, 32), left(p_note, 2000), p_staff_id, v_off,
          p_category is not null, v_attempt)
  on conflict (endpoint_id) do update
    set started_at = now(), failed_at = null, attempt = excluded.attempt,
        -- A failed delete for child sexual abuse whose endpoint was never
        -- turned back on (which clears it) still stands, with the reason
        -- and staff member that decided it.
        category = case when public.endpoint_deletions.category = 'csam' then 'csam'
                        else excluded.category end,
        note = case when public.endpoint_deletions.category = 'csam'
                    then public.endpoint_deletions.note else excluded.note end,
        staff_id = case when public.endpoint_deletions.category = 'csam'
                        then public.endpoint_deletions.staff_id else excluded.staff_id end,
        turned_off = excluded.turned_off,
        staff_delete = excluded.staff_delete
  returning evidence_report_id into v_report;
  return jsonb_build_object('status', 'ok', 'turned_off', v_off, 'evidence_report_id', v_report,
                            'attempt', v_attempt);
end;
$$;

revoke all on function public.ops_begin_endpoint_delete(uuid, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.ops_begin_endpoint_delete(uuid, text, text, text, uuid) to service_role;
commit;

-- A delete stopped: turning the endpoint back on is allowed again, a new
-- try keeps using the evidence's report, and a staff delete logs the
-- takedown it leaves (with the delete's category, reason and staff member)
-- when it turned the endpoint off or its category is not the takedown's in
-- force (a delete for child sexual abuse of an endpoint off for spam, or
-- one retried after a process stopped), never replacing a takedown for
-- child sexual abuse with one for something else (as a retry never
-- replaces the category, above), here, under the endpoint's row lock, so
-- the row takes its place in the order the endpoint changed. The web app
-- wrote that row itself after this, outside the lock, until 00121. The
-- account's row is locked for key share first, as the log row's foreign key
-- would, so an account deletion (which locks the account, then its
-- endpoints) waits rather than deadlocks. Only the try p_attempt names
-- (ops_begin_endpoint_delete()'s `attempt`) is marked: a try that stalled
-- and was followed by another changes nothing. The 00116 signature, which
-- named no try, is dropped in the same transaction.
begin;
drop function if exists public.ops_fail_endpoint_delete(uuid);
create or replace function public.ops_fail_endpoint_delete(p_endpoint_id uuid, p_attempt uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  v_deletion record;
  v_endpoint record;
  v_there    boolean;
begin
  perform 1 from public.users
   where id = (select user_id from public.endpoints where id = p_endpoint_id)
     for key share;
  select e.user_id, e.slug, e.disabled_reason,
         (select m.category from public.moderation_actions m
           where m.id = e.disabled_log_id) as in_force
    into v_endpoint
    from public.endpoints e where e.id = p_endpoint_id for no key update;
  v_there := found;
  update public.endpoint_deletions
     set failed_at = now()
   where endpoint_id = p_endpoint_id and failed_at is null and attempt = p_attempt
  returning turned_off, category, note, staff_id, staff_delete into v_deletion;
  if not found or not v_there then
    return;
  end if;
  if v_deletion.staff_delete
     and v_deletion.category is not null
     and v_endpoint.disabled_reason in ('staff', 'abuse')
     and (v_deletion.turned_off
          or v_deletion.category is distinct from v_endpoint.in_force)
     and not (v_endpoint.in_force is not distinct from 'csam'
              and v_deletion.category is distinct from 'csam') then
    insert into public.moderation_actions
      (user_id, endpoint_id, slug, action, category, reason, staff_id)
    values (v_endpoint.user_id, p_endpoint_id, v_endpoint.slug, 'turn_off',
            v_deletion.category,
            left(coalesce(v_deletion.note, 'Left off by a delete that failed.'), 2000),
            (select u.id from public.users u where u.id = v_deletion.staff_id));
  end if;
end;
$$;

revoke all on function public.ops_fail_endpoint_delete(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_fail_endpoint_delete(uuid, uuid) to service_role;
commit;

-- Deletes up to p_limit of the endpoint's requests for the delete p_attempt
-- is, only while that try is still under way (not failed, not followed by
-- another), checked under a share lock on the endpoint that turning it back
-- on and beginning another try wait for: a try that stalled past 30 minutes
-- never deletes what a live endpoint captured since, nor what a newer try
-- is about to keep as evidence. The account's row is locked for key share
-- first, as finishing locks it. Answers how many went (0 once none are
-- left), or -1 when the try no longer runs. Called until it answers 0.
create or replace function public.ops_delete_endpoint_requests(
  p_endpoint_id uuid,
  p_attempt     uuid,
  p_limit       integer default 5000
)
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_count integer;
begin
  perform 1 from public.users
   where id = (select user_id from public.endpoints where id = p_endpoint_id)
     for key share;
  perform 1 from public.endpoints where id = p_endpoint_id for share;
  if not exists (select 1 from public.endpoint_deletions d
                  where d.endpoint_id = p_endpoint_id
                    and d.failed_at is null
                    and d.attempt = p_attempt) then
    return -1;
  end if;
  delete from public.requests r
   where r.id in (select q.id from public.requests q
                   where q.endpoint_id = p_endpoint_id
                   limit greatest(1, least(coalesce(p_limit, 5000), 20000)));
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.ops_delete_endpoint_requests(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.ops_delete_endpoint_requests(uuid, uuid, integer) to service_role;

-- Deletes the endpoint whose delete p_attempt is (its requests already
-- gone), and for a staff delete logs it in the same transaction, so the
-- record that holds statements back for child sexual abuse
-- (ops_child_abuse_hold()) replaces the delete row the moment it goes,
-- never a moment later or not at all. A report's delete that took over a
-- staff delete for child sexual abuse (whose category a new try keeps) logs
-- it too, since nothing else would hold once the delete row goes; a
-- report's delete otherwise logs nothing, its report records it.
-- p_report_id is the report holding evidence kept for it. Answers {status,
-- log_id}: status 'deleted', 'gone' (the endpoint is gone already) or
-- 'stopped' (the endpoint is there but this try is no longer under way:
-- marked failed, as turning it back on after a stalled delete does, or
-- followed by another try). Locks as ops_fail_endpoint_delete() does.
begin;
drop function if exists public.ops_finish_endpoint_delete(uuid, uuid);
create or replace function public.ops_finish_endpoint_delete(
  p_endpoint_id uuid,
  p_attempt     uuid,
  p_report_id   uuid default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_endpoint record;
  v_deletion record;
  v_log      bigint;
begin
  perform 1 from public.users
   where id = (select user_id from public.endpoints where id = p_endpoint_id)
     for key share;
  select e.user_id, e.slug into v_endpoint
    from public.endpoints e where e.id = p_endpoint_id for update;
  if not found then
    return jsonb_build_object('status', 'gone', 'log_id', null);
  end if;
  select d.category, d.note, d.staff_id, d.staff_delete into v_deletion
    from public.endpoint_deletions d
   where d.endpoint_id = p_endpoint_id and d.failed_at is null
     and d.attempt = p_attempt;
  if not found then
    return jsonb_build_object('status', 'stopped', 'log_id', null);
  end if;
  delete from public.endpoints where id = p_endpoint_id;
  if v_deletion.category = 'csam'
     or (v_deletion.staff_delete and v_deletion.category is not null) then
    insert into public.moderation_actions
      (user_id, slug, action, category, reason, report_id, staff_id)
    values (v_endpoint.user_id, v_endpoint.slug, 'delete_endpoint', v_deletion.category,
            left(coalesce(v_deletion.note, 'Deleted from the operations center.'), 2000),
            p_report_id,
            (select u.id from public.users u where u.id = v_deletion.staff_id))
    returning id into v_log;
  end if;
  return jsonb_build_object('status', 'deleted', 'log_id', v_log);
end;
$$;

revoke all on function public.ops_finish_endpoint_delete(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_finish_endpoint_delete(uuid, uuid, uuid) to service_role;
commit;

-- 5. A report that took no action of its own (acted_at) is resolved as
-- removed only while its endpoint is gone or off: a staff delete whose
-- evidence it holds and that stopped after the endpoint was turned back on
-- removed nothing, and the hold reads a report resolved as removed for
-- child sexual abuse as standing for good. A report that took the endpoint
-- down itself may still be resolved as removed once it is back on, as
-- after the owner fixed it. Otherwise as in 00116.
create or replace function public.ops_resolve_endpoint_report(
  p_report_id uuid,
  p_staff_id  uuid,
  p_outcome   text,
  p_note      text
)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report public.abuse_reports%rowtype;
begin
  if p_outcome not in ('removed', 'kept') then
    raise exception 'invalid outcome: %', p_outcome using errcode = '22023';
  end if;
  select * into v_report from public.abuse_reports
   where id = p_report_id and target = 'endpoint'
     for update;
  if not found then
    return 'not_found';
  end if;
  if v_report.status <> 'open' then
    return 'not_open';
  end if;
  if p_outcome = 'removed' and v_report.acted_at is null
     and exists (select 1 from public.endpoints e
                  where e.id = v_report.endpoint_id and e.disabled_at is null) then
    return 'endpoint_on';
  end if;
  -- A delete stands while the endpoint is gone or still off; one that
  -- failed and was turned back on does not.
  if p_outcome = 'kept' and v_report.acted_at is not null and (
       (v_report.endpoint_deleted_at is not null
        and not exists (select 1 from public.endpoints e
                         where e.id = v_report.endpoint_id and e.disabled_at is null))
    or exists (select 1 from public.endpoints e
                where e.id = v_report.endpoint_id and e.disabled_reason = 'abuse')
    or exists (select 1 from public.users u
                 join public.account_suspensions s on s.user_id = u.id
                where u.id = v_report.user_id and u.suspended_at is not null
                  and s.report_id = v_report.id)) then
    return 'action_stands';
  end if;
  update public.abuse_reports
     set status = 'resolved',
         outcome = left(p_outcome || ': ' || p_note, 200),
         resolved_by = p_staff_id,
         resolved_at = now()
   where id = p_report_id;
  return 'ok';
end;
$$;

revoke all on function public.ops_resolve_endpoint_report(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.ops_resolve_endpoint_report(uuid, uuid, text, text) to service_role;

-- Endpoints off for a takedown before this migration name it by 00116's
-- rule: the newest turn_off for their current reason since they went off.
update public.endpoints e
   set disabled_log_id = (
         select m.id from public.moderation_actions m
          where m.endpoint_id = e.id and m.action = 'turn_off'
            and (m.report_id is null) = (e.disabled_reason = 'staff')
            and m.created_at >= e.disabled_at
          order by m.id desc
          limit 1)
 where e.disabled_reason in ('staff', 'abuse')
   and e.disabled_log_id is null;

notify pgrst, 'reload schema';
