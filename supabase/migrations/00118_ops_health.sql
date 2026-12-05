-- 00118: billing exceptions, system health and the staff audit log in /ops
--
-- Three operations center pages read what this migration adds:
--
-- 1. Billing exceptions (/ops/billing) list what the billing code leaves for
--    a person (second plan subscriptions, adopted plans, changes whose
--    outcome is not known, paid checkout links that bought something else,
--    lapsed domains, refused overage reports, ...). Cases that would
--    otherwise live only in an audit event or in a row a cleanup deletes
--    are kept in billing_exceptions, written by triggers in the same
--    transaction as what makes them; the rest are rows the app keeps
--    anyway. Staff mark an item handled with a note: ops_exceptions_handled
--    keeps that, keyed by the item, so the list empties.
--
-- 2. System health (/ops/health) reads queue depths with ops_health_queues(),
--    failed deliveries per hour with ops_failed_deliveries_by_hour(), and
--    the pg_cron jobs with ops_cron_jobs(). Every count stops at 10,000 and
--    every queue read walks an index (the overage part reads users and
--    teams as the reporter itself does every 30 seconds), so a backlog never
--    makes the page slow; the web app caches the answers for 30 seconds per
--    process. The overage reporter's claim now records when it first
--    claimed a range, so a send that keeps failing shows.
--
-- 3. The staff audit log (/ops/audit) pages through `ops.*` audit events.
--
-- New indexes, each partial and small, each justified where it is made.
-- pg_cron's run history is pruned to 14 days, which pg_cron itself never
-- does. Service-role only. Re-runnable. Apply in autocommit mode (the
-- indexes are built CONCURRENTLY).
-- ============================================================================


-- 0. When a verified domain started failing its checks ------------------------

-- A failing domain is a billing exception keyed by its failure streak, so a
-- note on one streak does not cover the next after the domain recovered in
-- between (verified_at stays put while a verified domain fails and recovers).
-- The checker sets it on the first failed check of a streak and clears it on
-- a passing one (lib/supabase/inbound-domains.ts). A nullable column without
-- a default changes only the catalog. Domains failing now count from their
-- last check, the best this migration knows.
alter table public.inbound_domains add column if not exists failing_since timestamptz;
update public.inbound_domains
   set failing_since = coalesce(last_checked_at, now())
 where status = 'verified' and failed_checks > 0 and failing_since is null;


-- 1. Billing exceptions and handled marks -------------------------------------

-- One row per case billing leaves for a person, written in the same
-- transaction as whatever the case is (lib/ops/billing-exceptions.ts reads
-- it). A case lived before only in the audit event beside its StatOSS
-- report, or in a row a cleanup job deletes (approvals a day past expiry,
-- checkout links 30 days on), and the list read them through bounded
-- windows: a failed audit insert, a burst of newer events or a cleanup that
-- ran first could each lose an open case. Here a case is written by
-- triggers on the rows that make it, so it cannot be lost on the way, and
-- repeats fold into its row, so the number of open cases, never the number
-- of events, is what the list reads:
--
-- * audit events (billing.duplicate_plan_reported and its team twin,
--   billing.plan_adopted, billing.attention_needed): a trigger on
--   audit_events, whose insert fails with it;
-- * checkout links paid with something else than they asked for, or
--   expired unsettled: a trigger on billing_checkouts, which also settles
--   an unsettled case once a late payment marks its link paid (or
--   superseded, when the payment was undone as a duplicate);
-- * billing changes whose outcome is not known: a trigger on approvals, on
--   the result (outcome_unknown) and on the delete of a change that never
--   recorded one (the list reads those from approvals while they last).
--
-- The key names the case the way the list shows it, e.g.
-- `dup:<account>:<subscription>:<reason>`, `attention:<kind>:<account>:<target>`,
-- `change:<approval>`, `checkout:mismatch:<link>`.
create table if not exists public.billing_exceptions (
  item_key     text primary key
               constraint billing_exceptions_key check (char_length(item_key) between 1 and 300),
  -- The audit action that recorded the case, or the table it was read from
  -- ('approvals', 'billing_checkouts').
  source       text not null,
  kind         text not null
               constraint billing_exceptions_kind check (kind ~ '^[a-z_]{1,64}$'),
  -- No foreign keys: a case outlives a deleted account or team.
  user_id      uuid,
  team_id      uuid,
  target_id    text,
  -- Ids, counts and our own codes (the audit event's metadata, or what the
  -- checkout link asked for and bought), never a customer's details.
  details      jsonb not null default '{}'::jsonb
               constraint billing_exceptions_details
               check (jsonb_typeof(details) = 'object' and pg_column_size(details) <= 8192),
  first_at     timestamptz not null,
  last_at      timestamptz not null,
  occurrences  integer not null default 1,
  -- How a repeat counts once staff marked the case handled: null, never (a
  -- redelivery of a one-off case for an order, subscription or approval);
  -- zero, at once (a second plan reported again); an interval, once it
  -- comes that long after the note (a failure billing records with every
  -- event of a subscription, whose redeliveries come in a burst).
  reopen_after interval,
  -- When the code settled the case itself: it leaves the list.
  settled_at   timestamptz
);

alter table public.billing_exceptions enable row level security;
revoke all on table public.billing_exceptions from public, anon, authenticated;
grant select, insert, update, delete on table public.billing_exceptions to service_role;

-- One row per item staff marked handled, keyed as the list names it (a case
-- above, or an item read live: `spend:<id>`, `refund:<id>`, `domain:...`).
create table if not exists public.ops_exceptions_handled (
  item_key   text primary key
             constraint ops_exceptions_handled_key check (char_length(item_key) between 1 and 300),
  note       text not null
             constraint ops_exceptions_handled_note check (char_length(note) between 1 and 1000),
  -- No foreign key: a staff account deleted later keeps the record.
  handled_by uuid not null,
  handled_at timestamptz not null default now()
);
-- An earlier draft of this migration allowed keys of 200 characters.
alter table public.ops_exceptions_handled drop constraint if exists ops_exceptions_handled_key;
alter table public.ops_exceptions_handled add constraint ops_exceptions_handled_key
  check (char_length(item_key) between 1 and 300);

alter table public.ops_exceptions_handled enable row level security;
revoke all on table public.ops_exceptions_handled from public, anon, authenticated;
grant select, insert, update, delete on table public.ops_exceptions_handled to service_role;

-- Records a case, or folds a repeat into it: a repeat of a case that can
-- open again counts and moves its time (and its details to the newest); a
-- repeat of a one-off case is a redelivery and changes nothing, except that
-- a case read from a row takes the row's current details (a team plan's
-- seats filled in after its order).
--
-- A repeat's time is never earlier than the moment it is folded in
-- (clock_timestamp(), under the row lock the upsert takes). Staff's note is
-- saved under the same lock (ops_mark_billing_exception_handled()), with
-- the time it was saved: a repeat that waited for the note therefore comes
-- after it and opens the case again, even when its event began before the
-- note was saved.
create or replace function public.record_billing_exception(
  p_key          text,
  p_source       text,
  p_kind         text,
  p_user_id      uuid,
  p_team_id      uuid,
  p_target_id    text,
  p_details      jsonb,
  p_at           timestamptz,
  p_reopen_after interval
)
returns void
language sql
security definer set search_path = ''
as $$
  insert into public.billing_exceptions as e
    (item_key, source, kind, user_id, team_id, target_id, details, first_at, last_at, reopen_after)
  values
    (p_key, p_source, p_kind, p_user_id, p_team_id, p_target_id,
     coalesce(p_details, '{}'::jsonb), p_at, p_at, p_reopen_after)
  on conflict (item_key) do update
     set occurrences = e.occurrences + (case when e.reopen_after is not null then 1 else 0 end),
         last_at = case when e.reopen_after is not null
                          then greatest(e.last_at, excluded.last_at, clock_timestamp())
                        else e.last_at end,
         details = case
                     when e.reopen_after is not null then excluded.details
                     when e.reopen_after is null and e.source = excluded.source
                          and excluded.source in ('approvals', 'billing_checkouts')
                       then excluded.details
                     else e.details
                   end;
$$;

-- The case an audit event records: its key, its kind and how a repeat
-- counts (null key: none). One function for the trigger and the backfill.
-- Attention kinds billing records with every event of a subscription
-- (renewals included) open again an hour after the note; one without a
-- target is its own case.
create or replace function public.billing_exception_of_audit(a public.audit_events)
returns table (item_key text, kind text, reopen_after interval)
language plpgsql
immutable
set search_path = ''
as $$
declare
  account text := coalesce(a.target_user_id::text, a.team_id::text, 'none');
  target  text := coalesce(a.target_id, a.id::text);
  k       text;
begin
  if a.action in ('billing.duplicate_plan_reported', 'team.duplicate_plan_reported') then
    return query select 'dup:' || account || ':' || target || ':'
                          || coalesce(a.metadata->>'reason', 'unknown'),
                        'duplicate_plan'::text, interval '0';
  elsif a.action = 'billing.plan_adopted' then
    return query select 'adopted:' || account || ':' || target, 'plan_adopted'::text, interval '0';
  elsif a.action = 'billing.attention_needed' then
    k := a.metadata->>'kind';
    -- Checkout links are recorded from billing_checkouts itself.
    if k is null or k !~ '^[a-z_]{1,64}$' or k in ('checkout_mismatch', 'checkout_unsettled') then
      return;
    end if;
    return query select
      case
        when a.target_id is null then 'attention:' || k || ':' || account || ':' || a.id
        when k = 'change_outcome_unknown' then 'change:' || a.target_id
        else 'attention:' || k || ':' || account || ':' || a.target_id
      end,
      k,
      case
        when k in ('addon_account_mismatch', 'team_product_not_a_plan') then interval '1 hour'
        when a.target_id is null then interval '0'
      end;
  end if;
end;
$$;

create or replace function public.billing_exception_from_audit()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  c record;
begin
  for c in select * from public.billing_exception_of_audit(new) loop
    perform public.record_billing_exception(
      c.item_key, new.action, c.kind, new.target_user_id, new.team_id, new.target_id,
      new.metadata, new.occurred_at, c.reopen_after);
  end loop;
  return null;
end;
$$;

-- The WHEN clause is checked before any function call, so every other audit
-- event pays nothing for this trigger. `create or replace`, so a re-run
-- never leaves a moment without it.
create or replace trigger audit_events_billing_exceptions
  after insert on public.audit_events
  for each row
  when (new.action in ('billing.duplicate_plan_reported', 'team.duplicate_plan_reported',
                       'billing.plan_adopted', 'billing.attention_needed'))
  execute function public.billing_exception_from_audit();

-- Whether a paid checkout link bought something else than it asked for:
-- boughtMatches() in lib/billing/checkout-links.ts, false where it answers
-- false. Unknown (a product missing, or a count not known yet) is not a
-- difference.
create or replace function public.billing_checkout_bought_differs(p_expected jsonb, p_bought jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when coalesce(jsonb_typeof(p_expected), '') <> 'object'
      or coalesce(jsonb_typeof(p_bought), '') <> 'object' then false
    when coalesce(jsonb_typeof(p_expected->'product'), '') <> 'string'
      or coalesce(jsonb_typeof(p_bought->'product'), '') <> 'string'
      or p_expected->>'product' = '' or p_bought->>'product' = '' then false
    when p_bought->>'product' <> p_expected->>'product' then true
    else (jsonb_typeof(p_expected->'seats') = 'number'
          and jsonb_typeof(p_bought->'seats') is not distinct from 'number'
          and p_expected->'seats' <> p_bought->'seats')
      or (jsonb_typeof(p_expected->'units') = 'number'
          and jsonb_typeof(p_bought->'units') is not distinct from 'number'
          and p_expected->'units' <> p_bought->'units')
      or false
  end;
$$;

-- The key of a mismatch case: the link and the Polar session that paid it.
-- A link whose purchase was undone (superseded) can be paid again through
-- another of its sessions, which is a new payment and so a new case, open
-- whatever staff noted on the first; the same payment recorded again
-- (later events filling in what it bought) keeps its case and the note.
create or replace function public.billing_checkout_mismatch_key(p_link uuid, p_paid_by text)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'checkout:mismatch:' || p_link || ':'
         || case when p_paid_by ~ '^[A-Za-z0-9_-]{1,128}$' then p_paid_by else 'unknown' end;
$$;

-- A link paid with something else (a top-up paid on a moved count, mismatch
-- `base`, is the billing webhook's own topup_count_mismatch case), a link
-- expired unsettled, the late payment that settles the second, and the
-- supersession (a duplicate undone) that settles either.
create or replace function public.billing_exception_from_checkout()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  if new.status = 'paid'
     and (new.mismatch = 'replaced'
          or (new.mismatch is null
              and coalesce(public.billing_checkout_bought_differs(new.expected, new.bought), false))) then
    perform public.record_billing_exception(
      public.billing_checkout_mismatch_key(new.id, new.paid_checkout_id),
      'billing_checkouts', 'checkout_mismatch',
      new.user_id, new.team_id, new.id::text,
      jsonb_build_object('item', new.item, 'bought', new.bought, 'mismatch', new.mismatch),
      coalesce(new.paid_at, new.created_at), null);
  end if;
  if new.status = 'expired' and new.expired_reason = 'unsettled' then
    perform public.record_billing_exception(
      'checkout:unsettled:' || new.id, 'billing_checkouts', 'checkout_unsettled',
      new.user_id, new.team_id, new.id::text,
      jsonb_build_object('item', new.item), new.expires_at, null);
  end if;
  if new.status in ('paid', 'superseded') then
    update public.billing_exceptions
       set settled_at = now()
     where item_key = 'checkout:unsettled:' || new.id
       and settled_at is null;
  end if;
  -- A paid link the webhook undid as a duplicate: its purchase is revoked
  -- and queued for a refund, so what it bought no longer needs a person.
  -- Every payment's case of the link (rare: no index beyond the key).
  if new.status = 'superseded' then
    update public.billing_exceptions
       set settled_at = now()
     where kind = 'checkout_mismatch'
       and target_id = new.id::text
       and settled_at is null;
  end if;
  return null;
end;
$$;

create or replace trigger billing_checkouts_billing_exceptions
  after insert or update on public.billing_checkouts
  for each row
  when (new.status in ('paid', 'expired', 'superseded'))
  execute function public.billing_exception_from_checkout();

-- An approval's billing change whose outcome is not known: recorded with
-- the result outcome_unknown, and, for a change whose run never recorded a
-- result (its process ended), when the row is deleted (the approvals
-- cleanup, a day after it expires; the list reads it from approvals until
-- then).
create or replace function public.billing_exception_from_approval()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  r public.approvals;
  team text;
begin
  if tg_op = 'DELETE' then
    r := old;
    -- A run still under way when its account was deleted is not a case.
    if r.completed_at is null or r.completed_at > now() - interval '10 minutes' then
      return null;
    end if;
  else
    r := new;
  end if;
  team := r.params->>'teamId';
  perform public.record_billing_exception(
    'change:' || r.id, 'approvals', 'change_outcome_unknown', r.user_id,
    case when team ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         then team::uuid end,
    r.id::text,
    jsonb_strip_nulls(jsonb_build_object(
      'change', coalesce(r.params->'quote'->>'change', r.result->>'change'),
      'unrecorded', case when r.result is null then true end)),
    coalesce(r.completed_at, now()), null);
  return null;
end;
$$;

create or replace trigger approvals_billing_exception_result
  after insert or update of result on public.approvals
  for each row
  when (new.action = 'billing.change' and new.status = 'completed'
        and new.result->>'code' = 'outcome_unknown')
  execute function public.billing_exception_from_approval();

create or replace trigger approvals_billing_exception_unrecorded
  after delete on public.approvals
  for each row
  when (old.action = 'billing.change' and old.status = 'completed' and old.result is null)
  execute function public.billing_exception_from_approval();

-- The cases there were before this migration: a year of audit events (the
-- audit log's own retention; one read of audit_events), checkout links
-- still kept, approvals still kept. A case the triggers already recorded
-- (an event that arrived between creating the trigger and this read, or a
-- run of the file again) keeps the earliest first time and its details, and
-- the larger count, so the backfill never takes a count or a history away.
insert into public.billing_exceptions as e
  (item_key, source, kind, user_id, team_id, target_id, details, first_at, last_at,
   occurrences, reopen_after)
select c.item_key,
       (array_agg(a.action order by a.occurred_at desc, a.id desc))[1],
       min(c.kind),
       (array_agg(a.target_user_id order by a.occurred_at desc, a.id desc))[1],
       (array_agg(a.team_id order by a.occurred_at desc, a.id desc))[1],
       (array_agg(a.target_id order by a.occurred_at desc, a.id desc))[1],
       -- A one-off case keeps its first event's details, as the trigger does.
       case when bool_or(c.reopen_after is not null)
            then (array_agg(a.metadata order by a.occurred_at desc, a.id desc))[1]
            else (array_agg(a.metadata order by a.occurred_at, a.id))[1] end,
       min(a.occurred_at),
       case when bool_or(c.reopen_after is not null) then max(a.occurred_at)
            else min(a.occurred_at) end,
       case when bool_or(c.reopen_after is not null) then count(*)::integer else 1 end,
       max(c.reopen_after)
  from public.audit_events a
  cross join lateral public.billing_exception_of_audit(a) c
 where a.action in ('billing.duplicate_plan_reported', 'team.duplicate_plan_reported',
                    'billing.plan_adopted', 'billing.attention_needed')
   and a.occurred_at > now() - interval '1 year'
 group by c.item_key
on conflict (item_key) do update
   set first_at = least(e.first_at, excluded.first_at),
       occurrences = greatest(e.occurrences, excluded.occurrences),
       last_at = case when e.reopen_after is not null then greatest(e.last_at, excluded.last_at)
                      else least(e.last_at, excluded.last_at) end,
       details = case
                   when e.reopen_after is null and excluded.first_at < e.first_at
                     then excluded.details
                   else e.details
                 end
 where e.reopen_after is not null or excluded.first_at < e.first_at;

-- An earlier draft of this migration keyed a mismatch by the link alone.
delete from public.ops_exceptions_handled
 where item_key ~ '^checkout:mismatch:[0-9a-f-]{36}$';
delete from public.billing_exceptions
 where item_key ~ '^checkout:mismatch:[0-9a-f-]{36}$';

-- Checkout links, each locked as it is read (FOR UPDATE), so a payment or
-- supersession that lands meanwhile is ordered with the backfill: one that
-- committed first is seen when the row is checked again under the lock (a
-- link paid since is skipped), and one that comes after waits and then
-- finds the case to settle.
insert into public.billing_exceptions
  (item_key, source, kind, user_id, team_id, target_id, details, first_at, last_at)
select public.billing_checkout_mismatch_key(b.id, b.paid_checkout_id),
       'billing_checkouts', 'checkout_mismatch',
       b.user_id, b.team_id, b.id::text,
       jsonb_build_object('item', b.item, 'bought', b.bought, 'mismatch', b.mismatch),
       coalesce(b.paid_at, b.created_at), coalesce(b.paid_at, b.created_at)
  from public.billing_checkouts b
 where b.status = 'paid'
   and (b.mismatch = 'replaced'
        or (b.mismatch is null
            and coalesce(public.billing_checkout_bought_differs(b.expected, b.bought), false)))
   for update of b
on conflict (item_key) do nothing;

insert into public.billing_exceptions
  (item_key, source, kind, user_id, team_id, target_id, details, first_at, last_at)
select 'checkout:unsettled:' || b.id, 'billing_checkouts', 'checkout_unsettled',
       b.user_id, b.team_id, b.id::text, jsonb_build_object('item', b.item),
       b.expires_at, b.expires_at
  from public.billing_checkouts b
 where b.status = 'expired' and b.expired_reason = 'unsettled'
   for update of b
on conflict (item_key) do nothing;

insert into public.billing_exceptions
  (item_key, source, kind, user_id, team_id, target_id, details, first_at, last_at)
select 'change:' || a.id, 'approvals', 'change_outcome_unknown', a.user_id,
       case when a.params->>'teamId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            then (a.params->>'teamId')::uuid end,
       a.id::text,
       jsonb_strip_nulls(jsonb_build_object(
         'change', coalesce(a.params->'quote'->>'change', a.result->>'change'))),
       coalesce(a.completed_at, a.created_at), coalesce(a.completed_at, a.created_at)
  from public.approvals a
 where a.action = 'billing.change' and a.status = 'completed'
   and a.result->>'code' = 'outcome_unknown'
on conflict (item_key) do nothing;

-- A timestamp as whole milliseconds, as JavaScript's Date.parse() reads it:
-- the live items' keys name times that way, since a timestamp's offset
-- (`+00:00`) is not allowed in a key.
create or replace function public.billing_exception_ms(p_at timestamptz)
returns text
language sql
immutable
set search_path = ''
as $$
  select floor(extract(epoch from p_at) * 1000)::bigint::text;
$$;

-- Every item the billing exceptions page lists, with staff's mark and
-- whether it still covers the item (a repeat after the note opens it again,
-- by its reopen_after). Three kinds of source:
--
-- * the cases in billing_exceptions;
-- * changes that never recorded a result, read from approvals while their
--   rows last;
-- * rows the app keeps anyway, read live: agent budget spends with no known
--   outcome (unsettled, or running past the 15 minutes the owner's email
--   job also waits, so their process ended mid-change), refunds held while
--   Polar has the subscription live (settled on the Refunds page, so never
--   by a note: `handleable` false), and failing or lapsed domains. Their
--   keys change when the row turns into another case (a domain's new
--   verification or new streak of failed checks), so a note covers such an
--   item until then.
--
-- All of it is filtered, counted and paged here, so an open item is never
-- pushed off a page by handled ones. The base of the functions the web app
-- calls.
drop function if exists public.ops_billing_exception_cases(boolean, integer, text);
drop function if exists public.ops_billing_exception_cases(boolean, integer);
drop function if exists public.billing_exception_cases();
create function public.billing_exception_cases()
returns table (
  item_key    text,
  source      text,
  kind        text,
  user_id     uuid,
  team_id     uuid,
  target_id   text,
  details     jsonb,
  first_at    timestamptz,
  last_at     timestamptz,
  occurrences integer,
  reopens     boolean,
  handleable  boolean,
  note        text,
  handled_by  uuid,
  handled_at  timestamptz,
  handled     boolean
)
language sql
stable
security definer set search_path = ''
as $$
  with cases as (
    select e.item_key, e.source, e.kind, e.user_id, e.team_id, e.target_id, e.details,
           e.first_at, e.last_at, e.occurrences, e.reopen_after, true as handleable
      from public.billing_exceptions e
     where e.settled_at is null
    union all
    -- The approvals cleanup keeps the table to a day past expiry.
    select 'change:' || a.id, 'approvals', 'change_outcome_unknown', a.user_id,
           case when a.params->>'teamId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then (a.params->>'teamId')::uuid end,
           a.id::text,
           jsonb_strip_nulls(jsonb_build_object(
             'change', a.params->'quote'->>'change', 'unrecorded', true)),
           a.completed_at, a.completed_at, 1, null::interval, true
      from public.approvals a
     where a.action = 'billing.change' and a.status = 'completed' and a.result is null
       and a.completed_at < now() - interval '10 minutes'
       and not exists (select 1 from public.billing_exceptions x where x.item_key = 'change:' || a.id)
    union all
    -- Through agent_budget_spends_open.
    select 'spend:' || s.id, 'agent_budget_spends', 'agent_spend_unsettled', s.user_id, s.team_id,
           s.polar_subscription_id,
           jsonb_build_object(
             'status', s.status, 'description', s.description, 'amountCents', s.amount_cents,
             'emailed', s.unknown_emailed_at is not null,
             'undeliverable', s.email_undeliverable),
           s.taken_at,
           coalesce(s.unsettled_at, case when s.status = 'running' then s.updated_at else s.taken_at end),
           1, null::interval, true
      from public.agent_budget_spends s
     where s.status in ('unsettled', 'running')
       and (s.status = 'unsettled' or s.updated_at < now() - interval '15 minutes')
    union all
    select 'refund:' || r.id, 'polar_refunds', 'refund_subscription_live', r.user_id, r.team_id,
           case when r.target like 'subscription:%' then substr(r.target, 14) end,
           jsonb_strip_nulls(jsonb_build_object('plannedCents', r.planned_cents)),
           r.created_at, r.updated_at, 1, null::interval, false
      from public.polar_refunds r
     where r.status in ('held', 'failed') and r.last_error = 'subscription_live'
    union all
    -- A lapse that a release made (another account proved the domain) is
    -- that account's doing, not a case; a lapse after the domain verified
    -- again since its release is.
    select case when d.status = 'lapsed'
                then 'domain:' || d.id || ':lapsed:'
                     || coalesce(public.billing_exception_ms(d.verified_at), 'never')
                else 'domain:' || d.id || ':verified:'
                     || coalesce(public.billing_exception_ms(d.verified_at), 'never') || ':'
                     || coalesce(public.billing_exception_ms(d.failing_since), 'unknown') end,
           'inbound_domains',
           case when d.status = 'lapsed' then 'domain_lapsed' else 'domain_lapsing' end,
           d.user_id, d.team_id, d.id::text,
           jsonb_build_object('domain', d.domain, 'failedChecks', d.failed_checks),
           coalesce(d.failing_since, d.last_checked_at, d.verified_at, now()),
           coalesce(d.last_checked_at, d.verified_at, now()),
           1, null::interval, true
      from public.inbound_domains d
     where (d.status = 'lapsed'
            and (d.released_at is null or d.verified_at > d.released_at))
        or (d.status = 'verified' and d.failed_checks > 0)
  )
  select c.item_key, c.source, c.kind, c.user_id, c.team_id, c.target_id, c.details,
         c.first_at, c.last_at, c.occurrences, c.reopen_after is not null, c.handleable,
         h.note, h.handled_by, h.handled_at,
         c.handleable
           and h.item_key is not null
           and (c.reopen_after is null
                or c.last_at <= h.handled_at
                or c.last_at < h.handled_at + c.reopen_after)
    from cases c
    left join public.ops_exceptions_handled h on h.item_key = c.item_key;
$$;

-- A page of items, newest first: open ones or handled ones, or the one item
-- a key names (p_handled null).
create function public.ops_billing_exception_cases(
  p_handled boolean,
  p_limit   integer default 500,
  p_key     text default null
)
returns table (
  item_key    text,
  source      text,
  kind        text,
  user_id     uuid,
  team_id     uuid,
  target_id   text,
  details     jsonb,
  first_at    timestamptz,
  last_at     timestamptz,
  occurrences integer,
  reopens     boolean,
  handleable  boolean,
  note        text,
  handled_by  uuid,
  handled_at  timestamptz,
  handled     boolean
)
language sql
stable
security definer set search_path = ''
as $$
  select c.*
    from public.billing_exception_cases() c
   where (p_key is null or c.item_key = p_key)
     and (p_handled is null or c.handled = p_handled)
   order by c.last_at desc, c.item_key
   limit greatest(p_limit, 0);
$$;

-- How many items are open, all of them, however many a page shows.
create or replace function public.ops_billing_exception_open_count()
returns bigint
language sql
stable
security definer set search_path = ''
as $$
  select count(*) from public.billing_exception_cases() c where not c.handled;
$$;

-- Marks an item handled with staff's note, or replaces the note, if it has
-- not happened again after `p_seen` (when it last happened as the page
-- showed it). A stored case is locked first, the lock a repeat takes in
-- record_billing_exception(): a repeat that committed before is seen here
-- ('moved', nothing saved), and one that comes after waits for the note and
-- then dates itself later than it, so it opens the case again. Answers
-- 'ok', 'moved', or 'not_found' (no such item now, or one settled on
-- another page).
create or replace function public.ops_mark_billing_exception_handled(
  p_key   text,
  p_note  text,
  p_staff uuid,
  p_seen  timestamptz
)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  v_at timestamptz;
  v_handleable boolean;
begin
  if p_seen is null then
    raise exception 'ops_mark_billing_exception_handled: when the item was seen is required';
  end if;
  select e.last_at into v_at
    from public.billing_exceptions e
   where e.item_key = p_key and e.settled_at is null
   for update;
  if not found then
    -- Read live, or from approvals: these do not repeat under one key.
    select c.last_at, c.handleable into v_at, v_handleable
      from public.billing_exception_cases() c
     where c.item_key = p_key;
    if not found or not v_handleable then
      return 'not_found';
    end if;
  end if;
  if v_at > p_seen then
    return 'moved';
  end if;
  insert into public.ops_exceptions_handled as h (item_key, note, handled_by, handled_at)
  values (p_key, p_note, p_staff, clock_timestamp())
  on conflict (item_key) do update
     set note = excluded.note, handled_by = excluded.handled_by, handled_at = excluded.handled_at;
  return 'ok';
end;
$$;

-- Settled cases, and cases staff's note still covers, go a year after they
-- last happened, as their audit events do, with their notes; open ones
-- stay until handled. Answers how many cases went.
create or replace function public.prune_billing_exceptions()
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  deleted integer;
begin
  -- One statement: a data-modifying CTE runs whether or not it is read.
  with gone as (
    delete from public.billing_exceptions e
     where e.last_at < now() - interval '1 year'
       and (e.settled_at is not null
            or e.item_key in (select c.item_key from public.billing_exception_cases() c
                               where c.handled))
    returning e.item_key
  ),
  notes as (
    delete from public.ops_exceptions_handled h
     using gone
     where h.item_key = gone.item_key
  )
  select count(*) into deleted from gone;
  -- Marks on items that are no longer listed (a spend settled, a domain
  -- verified again or on a new streak, whose key changed, a change that
  -- recorded a result after all) go a year after the note. A mark on an
  -- item still listed stays with it.
  delete from public.ops_exceptions_handled h
   where h.handled_at < now() - interval '1 year'
     and not exists (select 1 from public.billing_exceptions e where e.item_key = h.item_key)
     and h.item_key not in (select c.item_key from public.billing_exception_cases() c);
  return deleted;
end;
$$;

revoke all on function public.record_billing_exception(text, text, text, uuid, uuid, text, jsonb, timestamptz, interval) from public, anon, authenticated;
revoke all on function public.billing_exception_of_audit(public.audit_events) from public, anon, authenticated;
revoke all on function public.billing_exception_from_audit() from public, anon, authenticated;
revoke all on function public.billing_checkout_bought_differs(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.billing_checkout_mismatch_key(uuid, text) from public, anon, authenticated;
revoke all on function public.billing_exception_ms(timestamptz) from public, anon, authenticated;
revoke all on function public.billing_exception_from_checkout() from public, anon, authenticated;
revoke all on function public.billing_exception_from_approval() from public, anon, authenticated;
revoke all on function public.billing_exception_cases() from public, anon, authenticated;
revoke all on function public.ops_billing_exception_cases(boolean, integer, text) from public, anon, authenticated;
revoke all on function public.ops_billing_exception_open_count() from public, anon, authenticated;
revoke all on function public.prune_billing_exceptions() from public, anon, authenticated;
revoke all on function public.ops_mark_billing_exception_handled(text, text, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.record_billing_exception(text, text, text, uuid, uuid, text, jsonb, timestamptz, interval) to service_role;
grant execute on function public.ops_billing_exception_cases(boolean, integer, text) to service_role;
grant execute on function public.ops_billing_exception_open_count() to service_role;
grant execute on function public.prune_billing_exceptions() to service_role;
grant execute on function public.ops_mark_billing_exception_handled(text, text, uuid, timestamptz) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'prune-billing-exceptions';
select cron.schedule(
  'prune-billing-exceptions',
  '17 4 * * *',
  'select public.prune_billing_exceptions();'
);


-- 2. Indexes ------------------------------------------------------------------

-- A build that failed part way (the lock timeout can stop one) leaves its
-- index invalid, and `if not exists` would then skip it on a re-run: drop
-- any such index so it is built again. The drop takes an exclusive lock on
-- a busy table (email_deliveries, audit_events), so run this file with the
-- short lock_timeout AGENTS.md gives, never without it.
do $$
declare
  name text;
begin
  for name in
    select c.relname
      from pg_index i
      join pg_class c on c.oid = i.indexrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname in ('audit_events_ops', 'agent_budget_spends_open',
                         'email_deliveries_failed_finished')
       and not i.indisvalid
  loop
    execute format('drop index public.%I', name);
  end loop;
end;
$$;

-- The staff audit log walks `ops.*` events newest first. audit_events holds
-- every state change for a year, and staff actions are a sliver of it, so
-- the time index alone would read through everyone else's rows to fill a
-- page. Only staff actions enter this index.
create index concurrently if not exists audit_events_ops
  on public.audit_events (occurred_at desc, id desc)
  where action like 'ops.%';

-- An earlier draft of this migration indexed the billing exceptions' audit
-- events; the cases now have their own table (section 1).
drop index concurrently if exists public.audit_events_billing_exceptions;

-- Agent budget spends whose outcome is not known, for the billing
-- exceptions page: unsettled ones, and running ones whose process may have
-- ended mid-change. Spends are kept for good, and either is short-lived or
-- rare, so only those enter it.
-- An earlier draft of this migration indexed unsettled spends only.
drop index concurrently if exists public.agent_budget_spends_unsettled;

create index concurrently if not exists agent_budget_spends_open
  on public.agent_budget_spends (taken_at desc)
  where status in ('unsettled', 'running');

-- Failed deliveries per hour. The existing failed index is per endpoint;
-- without one by time the health page would read every failed delivery.
-- Only rows that end failed enter it (a small share of deliveries, and a
-- status change already breaks HOT updates through the partial indexes on
-- status).
create index concurrently if not exists email_deliveries_failed_finished
  on public.email_deliveries (finished_at)
  where status = 'failed';


-- 3. When an overage report was claimed --------------------------------------

-- The reporter claims an account's unreported overage under a 120-second
-- lease and takes it again only once the lease has run out, so the lease
-- says nothing about how long a send has been failing. The claim now stamps
-- when the range was first claimed (kept across retries, like the range
-- itself) and the confirmation clears it with the range, so the health page
-- can tell a send that keeps failing from one in flight. The four functions
-- are 00065's and 00070's with that one column added. Adding a nullable
-- column without a default rewrites nothing.
alter table public.users
  add column if not exists overage_reporting_since timestamptz,
  add column if not exists page_overage_reporting_since timestamptz;
alter table public.teams
  add column if not exists overage_reporting_since timestamptz,
  add column if not exists page_overage_reporting_since timestamptz;

-- Answers the lease too: it names this claim, so a refusal is set aside
-- only by the reporter still holding the range (set_aside_overage_report()).
-- Dropped first, since the earlier versions answered without it.
drop function if exists public.claim_overage_reports(integer, integer);
create function public.claim_overage_reports(
  p_limit integer default 50,
  p_lease_seconds integer default 120
)
returns table (
  account_kind      text,
  account_id        uuid,
  polar_customer_id text,
  from_total        bigint,
  to_total          bigint,
  lease             timestamptz
)
language plpgsql
security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  -- The candidates are read without locks and the update waits for each row:
  -- an account in overage is the one whose row captures hold most of the
  -- time, so skipping locked rows would keep skipping exactly it. The lease
  -- condition, re-checked under the lock, keeps two reporters apart.
  return query
  with candidate_users as (
    select c.id
      from public.users c
     where c.overage_total > c.overage_reported
       and c.polar_customer_id is not null
       and (c.overage_report_lease is null or c.overage_report_lease < now())
     limit greatest(p_limit, 0)
  ),
  claimed_users as (
    update public.users u
       set overage_reporting_to = coalesce(u.overage_reporting_to, u.overage_total),
           overage_reporting_since = coalesce(u.overage_reporting_since, now()),
           overage_report_lease = now() + make_interval(secs => p_lease_seconds)
      from candidate_users c
     where u.id = c.id
       and (u.overage_report_lease is null or u.overage_report_lease < now())
    returning 'user'::text, u.id, u.polar_customer_id, u.overage_reported, u.overage_reporting_to,
              u.overage_report_lease
  ),
  candidate_teams as (
    select c.id
      from public.teams c
     where c.overage_total > c.overage_reported
       and c.polar_customer_id is not null
       and (c.overage_report_lease is null or c.overage_report_lease < now())
     limit greatest(p_limit, 0)
  ),
  claimed_teams as (
    update public.teams t
       set overage_reporting_to = coalesce(t.overage_reporting_to, t.overage_total),
           overage_reporting_since = coalesce(t.overage_reporting_since, now()),
           overage_report_lease = now() + make_interval(secs => p_lease_seconds)
      from candidate_teams c
     where t.id = c.id
       and (t.overage_report_lease is null or t.overage_report_lease < now())
    returning 'team'::text, t.id, t.polar_customer_id, t.overage_reported, t.overage_reporting_to,
              t.overage_report_lease
  )
  select * from claimed_users
  union all
  select * from claimed_teams;
end;
$$;

create or replace function public.complete_overage_report(
  p_account_kind text,
  p_account_id   uuid,
  p_to_total     bigint
)
returns void
language plpgsql
security definer set search_path = ''
as $$
begin
  if p_account_kind = 'team' then
    update public.teams
       set overage_reported = p_to_total,
           overage_reporting_to = null,
           overage_reporting_since = null,
           overage_report_lease = null
     where id = p_account_id
       and overage_reporting_to = p_to_total;
  else
    update public.users
       set overage_reported = p_to_total,
           overage_reporting_to = null,
           overage_reporting_since = null,
           overage_report_lease = null
     where id = p_account_id
       and overage_reporting_to = p_to_total;
  end if;
end;
$$;

-- Answers the lease too: it names this claim, so a refusal is set aside
-- only by the reporter still holding the range (set_aside_overage_report()).
-- Dropped first, since the earlier versions answered without it.
drop function if exists public.claim_page_overage_reports(integer, integer);
create function public.claim_page_overage_reports(
  p_limit integer default 50,
  p_lease_seconds integer default 120
)
returns table (
  account_kind      text,
  account_id        uuid,
  polar_customer_id text,
  from_total        bigint,
  to_total          bigint,
  lease             timestamptz
)
language plpgsql
security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  -- The candidates are read without locks and the update waits for each row:
  -- an account in overage is the one whose row captures hold most of the
  -- time, so skipping locked rows would keep skipping exactly it. The lease
  -- condition, re-checked under the lock, keeps two reporters apart.
  return query
  with candidate_users as (
    select c.id
      from public.users c
     where c.page_overage_total > c.page_overage_reported
       and c.polar_customer_id is not null
       and (c.page_overage_report_lease is null or c.page_overage_report_lease < now())
     limit greatest(p_limit, 0)
  ),
  claimed_users as (
    update public.users u
       set page_overage_reporting_to = coalesce(u.page_overage_reporting_to, u.page_overage_total),
           page_overage_reporting_since = coalesce(u.page_overage_reporting_since, now()),
           page_overage_report_lease = now() + make_interval(secs => p_lease_seconds)
      from candidate_users c
     where u.id = c.id
       and (u.page_overage_report_lease is null or u.page_overage_report_lease < now())
    returning 'user'::text, u.id, u.polar_customer_id, u.page_overage_reported, u.page_overage_reporting_to,
              u.page_overage_report_lease
  ),
  candidate_teams as (
    select c.id
      from public.teams c
     where c.page_overage_total > c.page_overage_reported
       and c.polar_customer_id is not null
       and (c.page_overage_report_lease is null or c.page_overage_report_lease < now())
     limit greatest(p_limit, 0)
  ),
  claimed_teams as (
    update public.teams t
       set page_overage_reporting_to = coalesce(t.page_overage_reporting_to, t.page_overage_total),
           page_overage_reporting_since = coalesce(t.page_overage_reporting_since, now()),
           page_overage_report_lease = now() + make_interval(secs => p_lease_seconds)
      from candidate_teams c
     where t.id = c.id
       and (t.page_overage_report_lease is null or t.page_overage_report_lease < now())
    returning 'team'::text, t.id, t.polar_customer_id, t.page_overage_reported, t.page_overage_reporting_to,
              t.page_overage_report_lease
  )
  select * from claimed_users
  union all
  select * from claimed_teams;
end;
$$;

create or replace function public.complete_page_overage_report(
  p_account_kind text,
  p_account_id   uuid,
  p_to_total     bigint
)
returns void
language plpgsql
security definer set search_path = ''
as $$
begin
  if p_account_kind = 'team' then
    update public.teams
       set page_overage_reported = p_to_total,
           page_overage_reporting_to = null,
           page_overage_reporting_since = null,
           page_overage_report_lease = null
     where id = p_account_id
       and page_overage_reporting_to = p_to_total;
  else
    update public.users
       set page_overage_reported = p_to_total,
           page_overage_reporting_to = null,
           page_overage_reporting_since = null,
           page_overage_report_lease = null
     where id = p_account_id
       and page_overage_reporting_to = p_to_total;
  end if;
end;
$$;

revoke all on function public.claim_overage_reports(integer, integer) from public, anon, authenticated;
revoke all on function public.complete_overage_report(text, uuid, bigint) from public, anon, authenticated;
revoke all on function public.claim_page_overage_reports(integer, integer) from public, anon, authenticated;
revoke all on function public.complete_page_overage_report(text, uuid, bigint) from public, anon, authenticated;
grant execute on function public.claim_overage_reports(integer, integer) to service_role;
grant execute on function public.complete_overage_report(text, uuid, bigint) to service_role;
grant execute on function public.claim_page_overage_reports(integer, integer) to service_role;
grant execute on function public.complete_page_overage_report(text, uuid, bigint) to service_role;

-- Sets a range Polar refused for good aside, unbilled, and records the case
-- for a person in the same transaction (an attention event, which the
-- trigger in section 1 turns into a billing exception), so the range is
-- never set aside without a record. Only the reporter that still holds the
-- claim (`p_lease`, the lease its claim answered) sets it aside: once its
-- lease ran out another reporter may have claimed the same range and sent
-- it successfully, and that range must never read as unbilled. False when
-- the range is no longer this claim's: nothing is set aside or recorded.
-- An earlier draft of this migration took no lease.
drop function if exists public.set_aside_overage_report(text, text, uuid, bigint, bigint, text);
create or replace function public.set_aside_overage_report(
  p_resource     text,
  p_account_kind text,
  p_account_id   uuid,
  p_to_total     bigint,
  p_amount       bigint,
  p_event_id     text,
  p_lease        timestamptz
)
returns boolean
language plpgsql
security definer set search_path = ''
as $$
declare
  n integer;
begin
  if p_resource not in ('requests', 'pages') or p_account_kind not in ('user', 'team') then
    raise exception 'set_aside_overage_report: unknown resource or account kind';
  end if;
  if p_resource = 'pages' and p_account_kind = 'team' then
    update public.teams
       set page_overage_reported = p_to_total, page_overage_reporting_to = null,
           page_overage_reporting_since = null, page_overage_report_lease = null
     where id = p_account_id and page_overage_reporting_to = p_to_total
       and page_overage_report_lease = p_lease;
  elsif p_resource = 'pages' then
    update public.users
       set page_overage_reported = p_to_total, page_overage_reporting_to = null,
           page_overage_reporting_since = null, page_overage_report_lease = null
     where id = p_account_id and page_overage_reporting_to = p_to_total
       and page_overage_report_lease = p_lease;
  elsif p_account_kind = 'team' then
    update public.teams
       set overage_reported = p_to_total, overage_reporting_to = null,
           overage_reporting_since = null, overage_report_lease = null
     where id = p_account_id and overage_reporting_to = p_to_total
       and overage_report_lease = p_lease;
  else
    update public.users
       set overage_reported = p_to_total, overage_reporting_to = null,
           overage_reporting_since = null, overage_report_lease = null
     where id = p_account_id and overage_reporting_to = p_to_total
       and overage_report_lease = p_lease;
  end if;
  get diagnostics n = row_count;
  if n = 0 then
    return false;
  end if;
  insert into public.audit_events
    (actor_type, action, outcome, team_id, target_user_id, target_id, metadata)
  values
    ('system', 'billing.attention_needed', 'error',
     case when p_account_kind = 'team' then p_account_id end,
     case when p_account_kind = 'user' then p_account_id end,
     left(p_event_id, 128),
     jsonb_build_object('kind', 'overage_refused', 'resource', p_resource, 'amount', p_amount));
  return true;
end;
$$;

revoke all on function public.set_aside_overage_report(text, text, uuid, bigint, bigint, text, timestamptz) from public, anon, authenticated;
grant execute on function public.set_aside_overage_report(text, text, uuid, bigint, bigint, text, timestamptz) to service_role;


-- 4. Queue depths ------------------------------------------------------------

-- Each queue: how many wait (stopping at 10,000, with `capped`), how many
-- are due now or retrying among them, and the oldest item that is due. Every
-- count reads at most 10,001 rows through a partial index. Overage is read
-- from users and teams, as claim_overage_reports() reads it every 30 seconds
-- anyway.
create or replace function public.ops_health_queues()
returns jsonb
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  cap constant integer := 10000;
  result jsonb := '{}'::jsonb;
  n bigint;
  due bigint;
  retrying bigint;
  unclaimable bigint;
  failing bigint;
  idle bigint;
  oldest timestamptz;
begin
  -- Forwarding: every pending delivery, file drops included.
  select count(*), count(*) filter (where p.next_attempt_at <= now()),
         count(*) filter (where p.attempts > 0)
    into n, due, retrying
    from (select d.next_attempt_at, d.attempts
            from public.email_deliveries d
           where d.status = 'pending'
           order by d.next_attempt_at
           limit cap + 1) p;
  select d.next_attempt_at into oldest
    from public.email_deliveries d
   where d.status = 'pending' and d.next_attempt_at <= now()
   order by d.next_attempt_at
   limit 1;
  result := result || jsonb_build_object('forwarding', jsonb_build_object(
    'waiting', least(n, cap), 'due', least(due, cap), 'retrying', least(retrying, cap),
    'capped', n > cap, 'oldestDueAt', oldest));

  -- File drops: the pending deliveries of file_drop destinations. The
  -- oldest due one is looked up per destination (few, Business only)
  -- rather than taken from the capped sample, which may leave it out.
  select count(*), count(*) filter (where p.next_attempt_at <= now()),
         count(*) filter (where p.attempts > 0)
    into n, due, retrying
    from (select d.next_attempt_at, d.attempts
            from public.endpoint_destinations dest
            join public.email_deliveries d
              on d.destination_id = dest.id and d.status = 'pending'
           where dest.format = 'file_drop'
           limit cap + 1) p;
  select min(o.next_attempt_at) into oldest
    from public.endpoint_destinations dest
    cross join lateral (
      select d.next_attempt_at
        from public.email_deliveries d
       where d.destination_id = dest.id and d.status = 'pending' and d.next_attempt_at <= now()
       order by d.next_attempt_at
       limit 1
    ) o
   where dest.format = 'file_drop';
  result := result || jsonb_build_object('fileDrops', jsonb_build_object(
    'waiting', least(n, cap), 'due', least(due, cap), 'retrying', least(retrying, cap),
    'capped', n > cap, 'oldestDueAt', oldest));

  -- Parses: pending jobs, oldest first by the queue's own index. Due are
  -- the ones claim_request_parses() would take: a job under an unexpired
  -- lease is being parsed. The oldest due one is looked up on its own, past
  -- however many leased jobs come first, not taken from the capped sample.
  select count(*), count(*) filter (where p.locked_until is null or p.locked_until <= now()),
         count(*) filter (where p.attempts > 0)
    into n, due, retrying
    from (select r.created_at, r.attempts, r.locked_until
            from public.request_parses r
           where r.status = 'pending'
           order by r.created_at
           limit cap + 1) p;
  select r.created_at into oldest
    from public.request_parses r
   where r.status = 'pending' and (r.locked_until is null or r.locked_until <= now())
   order by r.created_at
   limit 1;
  result := result || jsonb_build_object('parses', jsonb_build_object(
    'waiting', least(n, cap), 'due', least(due, cap), 'retrying', least(retrying, cap),
    'capped', n > cap, 'oldestDueAt', oldest));

  -- Object storage deleter: every queued prefix, due as
  -- claim_storage_deletions() takes them (no unexpired lease).
  select count(*),
         count(*) filter (where coalesce(p.locked_until, '-infinity'::timestamptz) < now()),
         count(*) filter (where p.attempts > 0)
    into n, due, retrying
    from (select s.created_at, s.attempts, s.locked_until
            from public.storage_deletions s
           order by s.id
           limit cap + 1) p;
  -- The oldest due one on its own, as for parses (ids follow creation).
  select s.created_at into oldest
    from public.storage_deletions s
   where coalesce(s.locked_until, '-infinity'::timestamptz) < now()
   order by s.id
   limit 1;
  result := result || jsonb_build_object('storageDeletions', jsonb_build_object(
    'waiting', least(n, cap), 'due', least(due, cap), 'retrying', least(retrying, cap),
    'capped', n > cap, 'oldestDueAt', oldest));

  -- Refunds: the worker's queue (pending, and held rows still to be
  -- prepared), and the rows waiting for a person.
  if to_regclass('public.polar_refunds') is not null then
    execute $q$
      select count(*), count(*) filter (where p.next_attempt_at <= now()),
             count(*) filter (where p.attempts > 0)
        from (select r.next_attempt_at, r.attempts
                from public.polar_refunds r
               where r.status = 'pending' or (r.status = 'held' and r.orders is null)
               limit $1 + 1) p
    $q$ into n, due, retrying using cap;
    -- The oldest due one through the queue's index, not the capped sample.
    execute $q$
      select r.next_attempt_at
        from public.polar_refunds r
       where (r.status = 'pending' or (r.status = 'held' and r.orders is null))
         and r.next_attempt_at <= now()
       order by r.next_attempt_at
       limit 1
    $q$ into oldest;
    result := result || jsonb_build_object('refunds', jsonb_build_object(
      'waiting', least(n, cap), 'due', least(due, cap), 'retrying', least(retrying, cap),
      'capped', n > cap, 'oldestDueAt', oldest));
    execute $q$
      select count(*), min(p.created_at)
        from (select r.created_at from public.polar_refunds r
               where r.status in ('held', 'failed')
               order by r.created_at limit $1 + 1) p
    $q$ into n, oldest using cap;
    result := result || jsonb_build_object('refundsHeld', jsonb_build_object(
      'waiting', least(n, cap), 'capped', n > cap, 'oldestAt', oldest));
  end if;

  -- Overage reporter: accounts with overage Polar has not been told about
  -- yet (normal for an account in overage, between reports), by resource,
  -- since each has its own reporter. A range first claimed over a minute
  -- ago and still unconfirmed is failing: a send that succeeds confirms
  -- within its tick (a row claimed before section 3 stamped claims dates
  -- from its lease). A lease that ran out over five minutes ago means no
  -- reporter claims it at all. Overage on an account without a Polar
  -- customer is never claimed, so it is counted apart.
  select count(*) filter (where o.requests or o.pages),
         count(*) filter (where o.requests),
         count(*) filter (where o.pages),
         count(*) filter (where o.claimed < now() - interval '60 seconds'),
         count(*) filter (where o.idle),
         count(*) filter (where o.no_customer),
         min(o.claimed) filter (where o.claimed < now() - interval '60 seconds')
    into n, due, retrying, failing, idle, unclaimable, oldest
    from (
      select (u.overage_total > u.overage_reported) as requests,
             (u.page_overage_total > u.page_overage_reported) as pages,
             least(case when u.overage_reporting_to is not null
                        then coalesce(u.overage_reporting_since, u.overage_report_lease - interval '120 seconds') end,
                   case when u.page_overage_reporting_to is not null
                        then coalesce(u.page_overage_reporting_since, u.page_overage_report_lease - interval '120 seconds') end)
               as claimed,
             ((u.overage_reporting_to is not null and u.overage_report_lease < now() - interval '5 minutes')
               or (u.page_overage_reporting_to is not null and u.page_overage_report_lease < now() - interval '5 minutes'))
               as idle,
             u.polar_customer_id is null as no_customer
        from public.users u
       where u.overage_total > u.overage_reported or u.page_overage_total > u.page_overage_reported
      union all
      select (t.overage_total > t.overage_reported),
             (t.page_overage_total > t.page_overage_reported),
             least(case when t.overage_reporting_to is not null
                        then coalesce(t.overage_reporting_since, t.overage_report_lease - interval '120 seconds') end,
                   case when t.page_overage_reporting_to is not null
                        then coalesce(t.page_overage_reporting_since, t.page_overage_report_lease - interval '120 seconds') end),
             ((t.overage_reporting_to is not null and t.overage_report_lease < now() - interval '5 minutes')
               or (t.page_overage_reporting_to is not null and t.page_overage_report_lease < now() - interval '5 minutes')),
             t.polar_customer_id is null
        from public.teams t
       where t.overage_total > t.overage_reported or t.page_overage_total > t.page_overage_reported
    ) o;
  result := result || jsonb_build_object('overage', jsonb_build_object(
    'waiting', n, 'requestsWaiting', due, 'pagesWaiting', retrying, 'stuck', failing,
    'idle', idle, 'noCustomer', unclaimable, 'oldestClaimedAt', oldest));

  -- Deliveries that failed for good in the last hour.
  select count(*) into n
    from (select 1 from public.email_deliveries d
           where d.status = 'failed' and d.finished_at > now() - interval '1 hour'
           limit cap + 1) p;
  result := result || jsonb_build_object('failedLastHour', jsonb_build_object(
    'count', least(n, cap), 'capped', n > cap));

  return result || jsonb_build_object('asOf', now());
end;
$$;

revoke all on function public.ops_health_queues() from public, anon, authenticated;
grant execute on function public.ops_health_queues() to service_role;


-- 5. Failed deliveries per hour ---------------------------------------------

-- The last 24 hours by hour, every hour present (zero where nothing
-- failed), the current one last. Rows are read newest first through
-- email_deliveries_failed_finished, at most 100,000 of them: past that the
-- counts are a floor and `capped` says so.
create or replace function public.ops_failed_deliveries_by_hour()
returns table (hour timestamptz, failed bigint, capped boolean)
language sql
stable
security definer set search_path = ''
as $$
  with recent as (
    select d.finished_at
      from public.email_deliveries d
     where d.status = 'failed'
       and d.finished_at > date_trunc('hour', now()) - interval '23 hours'
     order by d.finished_at desc
     limit 100001
  ),
  bounded as (
    select (select count(*) from recent) > 100000 as capped
  ),
  hours as (
    select generate_series(
             date_trunc('hour', now()) - interval '23 hours',
             date_trunc('hour', now()),
             interval '1 hour'
           ) as hour
  ),
  counts as (
    select date_trunc('hour', r.finished_at) as hour, count(*) as failed
      from recent r
     group by 1
  )
  select h.hour, coalesce(c.failed, 0) as failed, b.capped
    from hours h
    cross join bounded b
    left join counts c on c.hour = h.hour
   order by h.hour;
$$;

revoke all on function public.ops_failed_deliveries_by_hour() from public, anon, authenticated;
grant execute on function public.ops_failed_deliveries_by_hour() to service_role;


-- 6. pg_cron jobs -------------------------------------------------------------

-- Every job with its last run and its failures in the last 24 hours. Counts
-- and failures come from the newest 20,000 runs (runid is a sequence, so its
-- primary key reaches them without a scan; production runs about 6,000 a
-- day, so the window covers more than 24 hours). A job with no run in that
-- window (a daily job that stopped, say) has its last run looked up on its
-- own, walking the primary key back through the 14 days of history kept;
-- only such jobs pay for it, so a stopped job keeps showing when it last
-- ran instead of looking fine. When the window does not reach back 24
-- hours (more than 20,000 runs in a day), counts_partial says the counts
-- are a floor. Messages are cut to 300 characters. SECURITY DEFINER:
-- clients have no access to the cron schema, and the service role reads it
-- only through this. Dropped first, since an earlier draft returned fewer
-- columns.
drop function if exists public.ops_cron_jobs();
create function public.ops_cron_jobs()
returns table (
  jobid bigint,
  jobname text,
  schedule text,
  active boolean,
  last_start timestamptz,
  last_end timestamptz,
  last_status text,
  last_message text,
  runs_24h bigint,
  failures_24h bigint,
  last_failure_at timestamptz,
  last_failure_message text,
  counts_partial boolean
)
language sql
stable
security definer set search_path = ''
as $$
  with recent as (
    select r.jobid, r.status, r.return_message, r.start_time, r.end_time, r.runid
      from cron.job_run_details r
     where r.runid > (select coalesce(max(x.runid), 0) - 20000 from cron.job_run_details x)
  ),
  -- A run pg_cron has queued but no worker has picked up yet has no
  -- start_time: the last run is the newest that started, so runs piling up
  -- unstarted read as a job that has not run.
  latest as (
    select distinct on (r.jobid) r.jobid, r.start_time, r.end_time, r.status, r.return_message
      from recent r
     where r.start_time is not null
     order by r.jobid, r.runid desc
  ),
  -- A failure's time is its start, else its end. Runs pg_cron marks failed
  -- when the server restarts ('server restarted', from 'starting' or
  -- 'running') may carry neither: they count as inside the window when
  -- they were queued after a run that started inside it (runid is the
  -- order runs were queued in, and pg_cron starts a run as it queues it),
  -- and their failure has no time to show.
  failures as (
    select distinct on (r.jobid) r.jobid, coalesce(r.start_time, r.end_time) as at, r.return_message
      from recent r
     where r.status = 'failed'
     order by r.jobid, r.runid desc
  ),
  window_start as (
    select min(r.runid) as runid from recent r where r.start_time > now() - interval '24 hours'
  ),
  -- Whether runs older than the window exist while the window starts
  -- inside the last 24 hours.
  bounds as (
    select coalesce(min(r.start_time) > now() - interval '24 hours', false)
           and exists (select 1 from cron.job_run_details x
                        where x.runid <= (select coalesce(max(y.runid), 0) - 20000
                                            from cron.job_run_details y)) as partial
      from recent r
  ),
  counts as (
    select r.jobid,
           count(*) filter (where r.start_time > now() - interval '24 hours') as runs,
           count(*) filter (
             where r.status = 'failed'
               and (coalesce(r.start_time, r.end_time) > now() - interval '24 hours'
                    or (r.start_time is null and r.end_time is null
                        and r.runid > (select w.runid from window_start w)))) as failed
      from recent r
     group by r.jobid
  )
  select j.jobid, j.jobname, j.schedule, j.active,
         coalesce(l.start_time, o.start_time), coalesce(l.end_time, o.end_time),
         coalesce(l.status, o.status), left(coalesce(l.return_message, o.return_message), 300),
         coalesce(c.runs, 0), coalesce(c.failed, 0),
         f.at, left(f.return_message, 300), b.partial
    from cron.job j
    cross join bounds b
    left join latest l on l.jobid = j.jobid
    left join failures f on f.jobid = j.jobid
    left join counts c on c.jobid = j.jobid
    -- Only for a job absent from the window: the outer condition is a
    -- one-time filter, so the others never run the lookup.
    left join lateral (
      select r.start_time, r.end_time, r.status, r.return_message
        from cron.job_run_details r
       where l.jobid is null
         and r.jobid = j.jobid
         and r.start_time is not null
         -- Bounded even before a long history is pruned (about a month here).
         and r.runid > (select coalesce(max(x.runid), 0) - 200000 from cron.job_run_details x)
       order by r.runid desc
       limit 1
    ) o on true
   order by j.jobname;
$$;

revoke all on function public.ops_cron_jobs() from public, anon, authenticated;
grant execute on function public.ops_cron_jobs() to service_role;


-- 7. Pruning pg_cron's run history -------------------------------------------

-- pg_cron keeps every run forever (cron.job_run_details grows by thousands
-- of rows a day here). Keep 14 days, at most 20,000 of the oldest runs a
-- time, so one run's delete stays a short transaction; each run reads the
-- table once (a scan and a bounded sort). Hourly, so a history never
-- pruned before catches up within days (480,000 rows a day, against about
-- 6,000 new); once caught up, a run reads the 14 days kept and deletes an
-- hour's worth.
create or replace function public.prune_cron_run_details()
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  deleted integer;
begin
  -- A run that never started has no start_time: it goes once 20,000 newer
  -- runs follow it.
  delete from cron.job_run_details
   where runid in (
     select r.runid from cron.job_run_details r
      where r.start_time < now() - interval '14 days'
         or (r.start_time is null
             and r.runid < (select coalesce(max(x.runid), 0) - 20000 from cron.job_run_details x))
      order by r.runid
      limit 20000
   );
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

revoke all on function public.prune_cron_run_details() from public, anon, authenticated;
grant execute on function public.prune_cron_run_details() to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'prune-cron-run-details';
select cron.schedule(
  'prune-cron-run-details',
  '53 * * * *',
  'select public.prune_cron_run_details();'
);
