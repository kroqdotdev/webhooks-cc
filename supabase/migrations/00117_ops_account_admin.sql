-- ============================================================================
-- 00117: account administration from the operations center
-- ============================================================================
-- Staff give an account or a team something without Polar (a comp grant)
-- and sign an account out everywhere.
--
-- 1. comp_grants records every grant: who gave what to which account or
--    team, why, and until when, and how it ended. One-time request blocks
--    and parsed-page credits are added to credit_requests and credit_pages,
--    the balances one-time orders fill (00065, 00070), so captures and
--    parses spend them exactly as they spend bought ones. Revoking one takes
--    back what is left of it, as a refunded order does, and never what was
--    added after it: every addition, given or bought, takes a credit_order
--    while it holds its account's or team's row lock, so that order is the
--    order the balance changed in (created_at, a transaction's start, is
--    not: a purchase that started before a grant can add its credits after).
--
-- 2. A complimentary plan: Pro or Business for an account, Teams or Team
--    Business with a number of seats for a team, until a date. The live one
--    is mirrored on the row (users.comp_plan and comp_until; teams.comp_plan,
--    comp_seats and comp_until), and a BEFORE UPDATE trigger keeps an
--    account or team without a Polar subscription on it, as 00087 and 00108
--    keep staff on Business, and running before those, so staff stay on
--    their own terms. It never fights:
--    - Polar: a real subscription wins. The moment the row stores a Polar
--      subscription id (the webhook applying a plan bought meanwhile), the
--      trigger ends the grant ('subscription') and leaves the webhook's
--      values alone. A grant is refused while a subscription is stored.
--    - The period job: the comp keeps cancel_at_period_end false and no
--      billing period of its own, so process_billing_period_resets() rolls
--      its 30-day quota period forward as it does a staff account's and
--      never downgrades it.
--    - The date: ops_end_expired_comp_plans(), every five minutes from
--      pg_cron, ends grants whose date has passed and puts an account
--      without a subscription back on Free (a team back to suspended), as
--      removing staff does. Until it runs, the trigger stops keeping a
--      grant past its date.
--
-- 3. ops_sign_out_everywhere(): deletes the account's GoTrue sessions, and
--    with them their refresh tokens (cascade), as a suspension does (00114).
--    ops_account_sessions() counts them and says when one was last active,
--    for the account page.
--
-- Everything is service-role only. Re-runnable. Apply in autocommit mode.
-- ============================================================================


-- 1. Grants ------------------------------------------------------------------

create table if not exists public.comp_grants (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references public.users(id) on delete cascade,
  team_id     uuid references public.teams(id) on delete cascade,
  kind        text not null,
  -- Blocks for requests (25,000 each) and pages (1,000 each).
  units       integer,
  -- What the blocks added: requests or pages.
  amount      bigint,
  plan        text,
  seats       integer,
  ends_at     timestamptz,
  reason      text not null,
  -- No foreign keys on staff: a staff account deleted later keeps the record.
  granted_by  uuid,
  created_at  timestamptz not null default now(),
  ended_at    timestamptz,
  end_reason  text,
  ended_by    uuid,
  -- Credits a revoke took back (what was left of them then).
  taken_back  bigint,
  constraint comp_grants_owner check (num_nonnulls(user_id, team_id) = 1),
  constraint comp_grants_kind check (kind in ('requests', 'pages', 'plan')),
  constraint comp_grants_reason check (char_length(btrim(reason)) between 3 and 1000),
  constraint comp_grants_end_reason check (
    end_reason is null or end_reason in ('expired', 'revoked', 'subscription', 'replaced')
  ),
  constraint comp_grants_ended check ((ended_at is null) = (end_reason is null))
);

-- A CHECK that evaluates to null passes, so every field a branch needs is
-- named with is not null. Dropped and added again so a rerun applies them
-- (the table is new: nothing to scan).
alter table public.comp_grants drop constraint if exists comp_grants_credits;
alter table public.comp_grants
  add constraint comp_grants_credits check (
    kind = 'plan'
    or (units is not null and units between 1 and 1000
        and amount is not null and amount > 0
        and plan is null and seats is null and ends_at is null)
  );
alter table public.comp_grants drop constraint if exists comp_grants_plan;
alter table public.comp_grants
  add constraint comp_grants_plan check (
    kind <> 'plan'
    or (units is null and amount is null and ends_at is not null and plan is not null and (
      (user_id is not null and plan in ('pro', 'business') and seats is null)
      or (team_id is not null and plan in ('team', 'team_business')
          and seats is not null and seats between 1 and 1000)
    ))
  );

alter table public.comp_grants enable row level security;
revoke all on table public.comp_grants from public, anon, authenticated;
grant select, insert, update on table public.comp_grants to service_role;

create index if not exists comp_grants_user
  on public.comp_grants (user_id, created_at desc) where user_id is not null;
create index if not exists comp_grants_team
  on public.comp_grants (team_id, created_at desc) where team_id is not null;
-- One live plan per account and per team; the expiry job walks this by date.
create unique index if not exists comp_grants_live_user_plan
  on public.comp_grants (user_id) where kind = 'plan' and ended_at is null and user_id is not null;
create unique index if not exists comp_grants_live_team_plan
  on public.comp_grants (team_id) where kind = 'plan' and ended_at is null and team_id is not null;
create index if not exists comp_grants_live_plans_by_end
  on public.comp_grants (ends_at) where kind = 'plan' and ended_at is null;

-- The order of one-time credit additions (comp grants and the one-time
-- orders in capacity_purchases). A row takes its value when it is inserted,
-- and both writers insert while they hold the owner's row lock:
-- grant_capacity_purchase() locks the account or team before it inserts
-- (00073), and ops_grant_comp_credits() updates the balance first. Two
-- additions for one owner therefore take their values in the order their
-- balance changes commit, whatever their transactions' start times, and
-- the revoke reads that order instead of created_at. Values of different
-- owners interleave, which nothing compares.
create sequence if not exists public.credit_additions_order;
revoke all on sequence public.credit_additions_order from public, anon, authenticated;
grant usage on sequence public.credit_additions_order to service_role;

-- The column on both tables, its default and the backfill run in one
-- transaction, so no row inserted meanwhile misses a value; rows that
-- predate the order are numbered together, by created_at, the best the
-- record has (capacity_purchases holds a few rows per paying account, and
-- comp_grants is new). Set for every row, read for credits only.
begin;
alter table public.comp_grants add column if not exists credit_order bigint;
alter table public.capacity_purchases add column if not exists credit_order bigint;
alter table public.comp_grants
  alter column credit_order set default nextval('public.credit_additions_order');
alter table public.capacity_purchases
  alter column credit_order set default nextval('public.credit_additions_order');
with pending as (
  select 'grant' as source, g.id, g.created_at
    from public.comp_grants g where g.credit_order is null
  union all
  select 'purchase', cp.id, cp.created_at
    from public.capacity_purchases cp where cp.credit_order is null
), numbered as materialized (
  select x.source, x.id, nextval('public.credit_additions_order') as n
    from (select * from pending order by created_at, source, id) x
), grants as (
  update public.comp_grants g set credit_order = numbered.n
    from numbered where numbered.source = 'grant' and g.id = numbered.id
)
update public.capacity_purchases cp set credit_order = numbered.n
  from numbered where numbered.source = 'purchase' and cp.id = numbered.id;
alter table public.comp_grants alter column credit_order set not null;
alter table public.capacity_purchases alter column credit_order set not null;
commit;

alter table public.users
  add column if not exists comp_plan  text,
  add column if not exists comp_until timestamptz;
-- Added NOT VALID and validated apart, so the scan of existing rows holds
-- no lock that blocks reads and captures.
alter table public.users drop constraint if exists users_comp_plan_check;
alter table public.users
  add constraint users_comp_plan_check check (
    (comp_plan is null and comp_until is null)
    or (comp_plan is not null and comp_plan in ('pro', 'business') and comp_until is not null)
  ) not valid;
alter table public.users validate constraint users_comp_plan_check;

alter table public.teams
  add column if not exists comp_plan  text,
  add column if not exists comp_seats integer,
  add column if not exists comp_until timestamptz;
alter table public.teams drop constraint if exists teams_comp_plan_check;
alter table public.teams
  add constraint teams_comp_plan_check check (
    (comp_plan is null and comp_seats is null and comp_until is null)
    or (comp_plan is not null and comp_plan in ('team', 'team_business')
        and comp_seats is not null and comp_seats between 1 and 1000
        and comp_until is not null)
  ) not valid;
alter table public.teams validate constraint teams_comp_plan_check;


-- 2. Keeping an account or a team on its complimentary plan -------------------

-- BEFORE triggers fire in name order: this runs after every plan trigger
-- except users_zz_keep_staff_plan, so a staff account stays on Business.
create or replace function public.users_keep_comp_plan()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  v_limit integer;
begin
  if new.comp_plan is null then
    return new;
  end if;
  -- A real subscription wins: the grant ends and the webhook's values stand.
  if new.polar_subscription_id is not null then
    update public.comp_grants
       set ended_at = now(), end_reason = 'subscription'
     where user_id = new.id and kind = 'plan' and ended_at is null;
    new.comp_plan := null;
    new.comp_until := null;
    return new;
  end if;
  -- Past its date: ops_end_expired_comp_plans() ends it within minutes.
  if new.comp_until <= now() then
    return new;
  end if;

  select pe.request_limit into v_limit
    from public.plan_entitlements pe where pe.key = new.comp_plan;
  new.plan := new.comp_plan;
  new.request_limit := coalesce(v_limit, new.request_limit);
  new.subscription_status := null;
  new.cancel_at_period_end := false;
  new.pending_plan := null;
  new.pending_interval := null;
  new.prorated_pages := null;
  new.prorated_window := null;
  -- A plain monthly quota period that the period job rolls forward.
  new.billing_interval := null;
  new.billing_period_end := null;
  if new.period_end is null then
    new.period_start := now();
    new.period_end := now() + interval '30 days';
    new.requests_used := 0;
  end if;
  return new;
end;
$$;

revoke all on function public.users_keep_comp_plan() from public, anon, authenticated;

-- create or replace: a rerun swaps the trigger in one statement, so no
-- update (a webhook storing a subscription) can slip between a drop and a
-- create and leave a grant live beside a paid plan.
create or replace trigger users_zy_keep_comp_plan
  before update on public.users
  for each row
  when (
    new.comp_plan is not null and (
      old.comp_plan is distinct from new.comp_plan
      or old.comp_until is distinct from new.comp_until
      or old.plan is distinct from new.plan
      or old.request_limit is distinct from new.request_limit
      or old.subscription_status is distinct from new.subscription_status
      or old.cancel_at_period_end is distinct from new.cancel_at_period_end
      or old.period_end is distinct from new.period_end
      or old.polar_subscription_id is distinct from new.polar_subscription_id
      or old.pending_plan is distinct from new.pending_plan
      or old.billing_interval is distinct from new.billing_interval
      or old.billing_period_end is distinct from new.billing_period_end
    )
  )
  execute function public.users_keep_comp_plan();

-- After teams_request_limit and before teams_zz_keep_staff_plan.
create or replace function public.teams_keep_comp_plan()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  v_per_seat integer;
  v_pool     integer;
begin
  if new.comp_plan is null then
    return new;
  end if;
  if new.polar_subscription_id is not null then
    update public.comp_grants
       set ended_at = now(), end_reason = 'subscription'
     where team_id = new.id and kind = 'plan' and ended_at is null;
    new.comp_plan := null;
    new.comp_seats := null;
    new.comp_until := null;
    return new;
  end if;
  if new.comp_until <= now() then
    return new;
  end if;

  new.subscription_status := 'active';
  new.business := new.comp_plan = 'team_business';
  new.seats := new.comp_seats;
  new.pending_seats := null;
  new.pending_seats_as_of := null;
  new.cancel_at_period_end := false;
  new.pending_plan := null;
  new.pending_interval := null;
  new.prorated_window := null;
  new.prorated_seat_requests := null;
  new.prorated_seat_pages := null;
  new.billing_interval := 'month';
  new.billing_period_end := null;
  new.paid_since := coalesce(new.paid_since, now());
  if new.period_end is null then
    new.period_start := now();
    new.period_end := now() + interval '30 days';
    new.requests_used := 0;
  end if;
  select pe.request_limit, pe.pool_requests into v_per_seat, v_pool
    from public.plan_entitlements pe
   where pe.key = new.comp_plan;
  if found then
    new.request_limit := new.seats::bigint * v_per_seat + v_pool;
  end if;
  return new;
end;
$$;

revoke all on function public.teams_keep_comp_plan() from public, anon, authenticated;

create or replace trigger teams_zy_keep_comp_plan
  before update on public.teams
  for each row
  when (
    new.comp_plan is not null and (
      old.comp_plan is distinct from new.comp_plan
      or old.comp_seats is distinct from new.comp_seats
      or old.comp_until is distinct from new.comp_until
      or old.subscription_status is distinct from new.subscription_status
      or old.polar_subscription_id is distinct from new.polar_subscription_id
      or old.business is distinct from new.business
      or old.seats is distinct from new.seats
      or old.pending_seats is distinct from new.pending_seats
      or old.request_limit is distinct from new.request_limit
      or old.cancel_at_period_end is distinct from new.cancel_at_period_end
      or old.period_end is distinct from new.period_end
      or old.pending_plan is distinct from new.pending_plan
      or old.billing_interval is distinct from new.billing_interval
      or old.billing_period_end is distinct from new.billing_period_end
      or old.prorated_window is distinct from new.prorated_window
    )
  )
  execute function public.teams_keep_comp_plan();


-- 3. Giving and ending a complimentary plan ----------------------------------

-- Gives an account (p_user_id) or a team (p_team_id) a plan until p_until.
-- A live grant is replaced (its period carries on); one given to a free
-- account or a suspended team starts a fresh 30-day quota period. Answers
-- the status: 'ok' with the grant id, 'not_found', 'staff' (staff are on
-- Business already; a team staff own is complimentary already),
-- 'subscribed' (a Polar subscription is stored: it wins, so a grant would
-- do nothing), 'invalid' (plan, seats or date), or 'seats' with the
-- member count when the team has more members than the seats given.
create or replace function public.ops_grant_comp_plan(
  p_user_id uuid,
  p_team_id uuid,
  p_plan    text,
  p_seats   integer,
  p_until   timestamptz,
  p_reason  text,
  p_staff   uuid
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_id       uuid;
  v_sub      text;
  v_plan     text;
  v_status   text;
  v_members  integer;
begin
  if num_nonnulls(p_user_id, p_team_id) <> 1
     or p_until is null or p_until <= now() + interval '1 hour'
     or p_until > now() + interval '3 years'
     or char_length(btrim(coalesce(p_reason, ''))) not between 3 and 1000 then
    return jsonb_build_object('status', 'invalid');
  end if;

  if p_user_id is not null then
    if p_plan not in ('pro', 'business') then
      return jsonb_build_object('status', 'invalid');
    end if;
    select u.polar_subscription_id, u.plan into v_sub, v_plan
      from public.users u where u.id = p_user_id for update;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;
    if exists (select 1 from public.staff s where s.user_id = p_user_id) then
      return jsonb_build_object('status', 'staff');
    end if;
    if v_sub is not null then
      return jsonb_build_object('status', 'subscribed');
    end if;

    update public.comp_grants
       set ended_at = now(), end_reason = 'replaced', ended_by = p_staff
     where user_id = p_user_id and kind = 'plan' and ended_at is null;
    insert into public.comp_grants (user_id, kind, plan, ends_at, reason, granted_by)
    values (p_user_id, 'plan', p_plan, p_until, btrim(p_reason), p_staff)
    returning id into v_id;

    -- From Free: a fresh period, as an upgrade starts one. The trigger
    -- sets the plan's limit. The plan is set here too, so the column
    -- triggers on it run: a lower plan in place of a higher one keeps the
    -- old retention for 7 days (00067), and paid_since is noted (00091).
    update public.users u
       set comp_plan = p_plan,
           comp_until = p_until,
           plan = p_plan,
           period_start = case when v_plan = 'free' then null else u.period_start end,
           period_end = case when v_plan = 'free' then null else u.period_end end
     where u.id = p_user_id;
    return jsonb_build_object('status', 'ok', 'id', v_id);
  end if;

  if p_plan not in ('team', 'team_business') or p_seats is null or p_seats not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid');
  end if;
  select t.polar_subscription_id, t.subscription_status into v_sub, v_status
    from public.teams t where t.id = p_team_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if public.team_is_staff_owned(p_team_id) then
    return jsonb_build_object('status', 'staff');
  end if;
  if v_sub is not null then
    return jsonb_build_object('status', 'subscribed');
  end if;
  select count(*) into v_members from public.team_members m where m.team_id = p_team_id;
  if v_members > p_seats then
    return jsonb_build_object('status', 'seats', 'members', v_members);
  end if;

  update public.comp_grants
     set ended_at = now(), end_reason = 'replaced', ended_by = p_staff
   where team_id = p_team_id and kind = 'plan' and ended_at is null;
  insert into public.comp_grants (team_id, kind, plan, seats, ends_at, reason, granted_by)
  values (p_team_id, 'plan', p_plan, p_seats, p_until, btrim(p_reason), p_staff)
  returning id into v_id;

  -- business is set here too, so the retention floor (00067) runs when
  -- Teams replaces Team Business.
  update public.teams t
     set comp_plan = p_plan,
         comp_seats = p_seats,
         comp_until = p_until,
         business = (p_plan = 'team_business'),
         period_start = case when v_status is null then null else t.period_start end,
         period_end = case when v_status is null then null else t.period_end end
   where t.id = p_team_id;
  return jsonb_build_object('status', 'ok', 'id', v_id);
end;
$$;

revoke all on function public.ops_grant_comp_plan(uuid, uuid, text, integer, timestamptz, text, uuid)
  from public, anon, authenticated;
grant execute on function public.ops_grant_comp_plan(uuid, uuid, text, integer, timestamptz, text, uuid)
  to service_role;

-- Ends a live plan grant ('revoked' by staff, or 'expired'). An account
-- without a subscription goes back to Free, a team without one to suspended
-- (as when staff ownership ends, 00108), unless staff keep it live anyway.
-- Answers 'ok', 'not_found', or 'ended' when it had ended already.
create or replace function public.ops_end_comp_plan(
  p_grant_id uuid,
  p_reason   text,
  p_staff    uuid
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_grant      public.comp_grants%rowtype;
  v_free_limit integer;
begin
  if p_reason not in ('revoked', 'expired') then
    raise exception 'unknown end reason %', p_reason using errcode = '22023';
  end if;
  select * into v_grant from public.comp_grants g where g.id = p_grant_id;
  if not found or v_grant.kind <> 'plan' then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- The account or team first, then the grant: the order the triggers use.
  if v_grant.user_id is not null then
    perform 1 from public.users u where u.id = v_grant.user_id for update;
  else
    perform 1 from public.teams t where t.id = v_grant.team_id for update;
  end if;
  select * into v_grant from public.comp_grants g where g.id = p_grant_id for update;
  -- Gone meanwhile: its account or team was deleted (cascade).
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_grant.ended_at is not null then
    return jsonb_build_object('status', 'ended');
  end if;

  update public.comp_grants
     set ended_at = now(), end_reason = p_reason, ended_by = p_staff
   where id = p_grant_id;

  if v_grant.user_id is not null then
    select pe.request_limit into v_free_limit
      from public.plan_entitlements pe where pe.key = 'free';
    update public.users u
       set comp_plan = null,
           comp_until = null
     where u.id = v_grant.user_id;
    -- As removing staff does (00087); staff_keep_plan keeps a staff account.
    update public.users u
       set plan = 'free',
           request_limit = coalesce(v_free_limit, 50),
           requests_used = 0,
           period_start = null,
           period_end = null,
           billing_interval = null,
           billing_period_end = null
     where u.id = v_grant.user_id
       and u.polar_subscription_id is null;
  else
    update public.teams t
       set comp_plan = null,
           comp_seats = null,
           comp_until = null
     where t.id = v_grant.team_id;
    -- As a staff team whose owner stops being staff (00108).
    update public.teams t
       set subscription_status = null,
           business = false,
           seats = 0,
           requests_used = 0,
           cancel_at_period_end = false,
           period_start = null,
           period_end = null,
           billing_interval = null,
           billing_period_end = null,
           pending_plan = null,
           pending_interval = null,
           pending_seats = null,
           pending_seats_as_of = null,
           prorated_window = null,
           prorated_seat_requests = null,
           prorated_seat_pages = null,
           block_requests = 0,
           overage_active = false
     where t.id = v_grant.team_id
       and t.polar_subscription_id is null
       and t.subscription_status is not null
       and not public.team_is_staff_owned(t.id);
  end if;
  return jsonb_build_object('status', 'ok');
end;
$$;

revoke all on function public.ops_end_comp_plan(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.ops_end_comp_plan(uuid, text, uuid) to service_role;

-- Ends every plan grant whose date has passed. How many it ended.
create or replace function public.ops_end_expired_comp_plans()
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_grant record;
  v_count integer := 0;
begin
  -- For this run's transaction only.
  perform set_config('lock_timeout', '2s', true);
  for v_grant in
    select g.id, g.user_id, g.team_id from public.comp_grants g
     where g.kind = 'plan' and g.ended_at is null and g.ends_at <= now()
     order by g.ends_at
     limit 500
  loop
    -- One grant that fails must not hold back the rest; it is tried again
    -- on the next run, and the warning lands in the cron run's log.
    begin
      -- The owner's lock first (the order every writer uses), waiting at
      -- most the lock_timeout set above: a capture holds the row for
      -- moments, so a busy account still ends on time, while one held
      -- longer fails here (lock_not_available) and is tried on the next
      -- run instead of holding up the batch. ops_end_comp_plan() then finds
      -- the lock held already.
      if v_grant.user_id is not null then
        perform 1 from public.users u where u.id = v_grant.user_id for update;
      else
        perform 1 from public.teams t where t.id = v_grant.team_id for update;
      end if;
      if (public.ops_end_comp_plan(v_grant.id, 'expired', null) ->> 'status') = 'ok' then
        v_count := v_count + 1;
      end if;
    exception when others then
      raise warning 'comp grant % did not end: %', v_grant.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.ops_end_expired_comp_plans() from public, anon, authenticated;
grant execute on function public.ops_end_expired_comp_plans() to service_role;


-- 4. One-time credits ---------------------------------------------------------

-- Adds p_units one-time blocks of requests (25,000 each) or parsed pages
-- (1,000 each) to an account or a team. 'ok' with the grant id and amount,
-- 'not_found' or 'invalid'.
create or replace function public.ops_grant_comp_credits(
  p_user_id uuid,
  p_team_id uuid,
  p_kind    text,
  p_units   integer,
  p_reason  text,
  p_staff   uuid
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_amount bigint;
  v_id     uuid;
begin
  if num_nonnulls(p_user_id, p_team_id) <> 1
     or p_kind not in ('requests', 'pages')
     or p_units is null or p_units not between 1 and 1000
     or char_length(btrim(coalesce(p_reason, ''))) not between 3 and 1000 then
    return jsonb_build_object('status', 'invalid');
  end if;
  v_amount := p_units::bigint * case
    when p_kind = 'pages' then public.capacity_page_block_pages()
    else public.capacity_block_requests()
  end;

  if p_user_id is not null then
    update public.users
       set credit_requests = credit_requests + case when p_kind = 'requests' then v_amount else 0 end,
           credit_pages = credit_pages + case when p_kind = 'pages' then v_amount else 0 end
     where id = p_user_id;
  else
    update public.teams
       set credit_requests = credit_requests + case when p_kind = 'requests' then v_amount else 0 end,
           credit_pages = credit_pages + case when p_kind = 'pages' then v_amount else 0 end
     where id = p_team_id;
  end if;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  insert into public.comp_grants (user_id, team_id, kind, units, amount, reason, granted_by)
  values (p_user_id, p_team_id, p_kind, p_units, v_amount, btrim(p_reason), p_staff)
  returning id into v_id;
  return jsonb_build_object('status', 'ok', 'id', v_id, 'amount', v_amount);
end;
$$;

revoke all on function public.ops_grant_comp_credits(uuid, uuid, text, integer, text, uuid)
  from public, anon, authenticated;
grant execute on function public.ops_grant_comp_credits(uuid, uuid, text, integer, text, uuid)
  to service_role;

-- Takes back what is left of a credit grant, at most what it added (as a
-- refunded order does, 00065): credits already spent stay spent. The
-- balance is shared with bought credits, so whatever was added to it after
-- the grant (one-time blocks bought and not refunded, later grants still
-- live) is never taken: the grant's credits count as spent first. 'ok' with
-- what was taken back, 'not_found', or 'ended'.
create or replace function public.ops_revoke_comp_credits(p_grant_id uuid, p_staff uuid)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_grant public.comp_grants%rowtype;
  v_have  bigint;
  v_since bigint;
  v_take  bigint;
begin
  select * into v_grant from public.comp_grants g where g.id = p_grant_id;
  if not found or v_grant.kind = 'plan' then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_grant.user_id is not null then
    select case when v_grant.kind = 'pages' then u.credit_pages else u.credit_requests end
      into v_have from public.users u where u.id = v_grant.user_id for update;
  else
    select case when v_grant.kind = 'pages' then t.credit_pages else t.credit_requests end
      into v_have from public.teams t where t.id = v_grant.team_id for update;
  end if;
  select * into v_grant from public.comp_grants g where g.id = p_grant_id for update;
  -- Gone meanwhile: its account or team was deleted (cascade).
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_grant.ended_at is not null then
    return jsonb_build_object('status', 'ended');
  end if;
  -- What was added after the grant, in the order the balance changed
  -- (credit_order), not by when each transaction started. With the owner
  -- locked, every addition that changed the balance has committed and is
  -- seen here, and none can start until this one ends.
  select coalesce(sum(cp.requests), 0) into v_since
    from public.capacity_purchases cp
   where cp.kind = case when v_grant.kind = 'pages' then 'page_credits' else 'credits' end
     and cp.refunded_at is null
     and cp.credit_order > v_grant.credit_order
     and (cp.user_id = v_grant.user_id or cp.team_id = v_grant.team_id);
  v_since := v_since + coalesce((
    select sum(g.amount) from public.comp_grants g
     where g.kind = v_grant.kind and g.id <> v_grant.id and g.ended_at is null
       and g.credit_order > v_grant.credit_order
       and (g.user_id = v_grant.user_id or g.team_id = v_grant.team_id)
  ), 0);
  v_take := least(v_grant.amount, greatest(coalesce(v_have, 0) - v_since, 0));

  if v_grant.user_id is not null then
    update public.users
       set credit_requests = credit_requests - case when v_grant.kind = 'requests' then v_take else 0 end,
           credit_pages = credit_pages - case when v_grant.kind = 'pages' then v_take else 0 end
     where id = v_grant.user_id;
  else
    update public.teams
       set credit_requests = credit_requests - case when v_grant.kind = 'requests' then v_take else 0 end,
           credit_pages = credit_pages - case when v_grant.kind = 'pages' then v_take else 0 end
     where id = v_grant.team_id;
  end if;
  update public.comp_grants
     set ended_at = now(), end_reason = 'revoked', ended_by = p_staff, taken_back = v_take
   where id = p_grant_id;
  return jsonb_build_object('status', 'ok', 'taken_back', v_take);
end;
$$;

revoke all on function public.ops_revoke_comp_credits(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_revoke_comp_credits(uuid, uuid) to service_role;


-- 5. Signing an account out everywhere ---------------------------------------

-- Deletes the account's GoTrue sessions; their refresh tokens go with them
-- (cascade), and GoTrue refuses an access token whose session is gone. How
-- many sessions there were.
create or replace function public.ops_sign_out_everywhere(p_user_id uuid)
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from auth.sessions where user_id = p_user_id;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.ops_sign_out_everywhere(uuid) from public, anon, authenticated;
grant execute on function public.ops_sign_out_everywhere(uuid) to service_role;

-- How many sessions the account has, and when one was last used, for the
-- account page (PostgREST does not reach the auth schema).
create or replace function public.ops_account_sessions(p_user_id uuid)
returns jsonb
language sql
stable
security definer set search_path = ''
as $$
  select jsonb_build_object(
    'count', count(*),
    'last_active', max(coalesce(s.refreshed_at at time zone 'utc', s.updated_at, s.created_at))
  )
    from auth.sessions s
   where s.user_id = p_user_id;
$$;

revoke all on function public.ops_account_sessions(uuid) from public, anon, authenticated;
grant execute on function public.ops_account_sessions(uuid) to service_role;


-- 6. The expiry job ----------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ops-comp-plans-end';
    perform cron.schedule(
      'ops-comp-plans-end',
      '*/5 * * * *',
      'select public.ops_end_expired_comp_plans()'
    );
  end if;
end;
$$;

notify pgrst, 'reload schema';
