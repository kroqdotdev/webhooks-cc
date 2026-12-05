-- ============================================================================
-- 00116: account and endpoint moderation from the operations center
-- ============================================================================
-- Until now staff could turn an endpoint off, delete it or suspend its
-- account only from inside a report (00114). This adds what staff need to
-- act from the account page and see every moderation state in one place.
--
-- 1. Timeouts. users.suspended_until: a suspension with an end. The web app
--    bans the account in GoTrue until then; the account-timeouts job lifts
--    the suspension when it ends (ops_end_timeouts(), the endpoints it
--    turned off come back on) and leaves a row for the web app, which lifts
--    what is left of GoTrue's ban and tells the owner that access is back
--    (never for child sexual abuse: the row carries the ended timeout's own
--    category, kept in account_suspensions). Lifting a suspension, whichever
--    path lifts it, clears the end with it. GoTrue's ban is never set from
--    what a caller believes: the web app reads the account, sets the ban to
--    match, and reads it again, until the two reads agree, so whichever
--    staff action or job writes GoTrue last leaves it as the database says.
--
-- 2. Bans. A permanent suspension that also stops the person coming back:
--    banned_emails keeps a keyed hash of the account's normalised email
--    address, which the before-user-created hook, the trigger that refuses
--    changed emails, and the web app's agent paths refuse. Keyed with
--    HMAC-SHA256 and a random per-deployment key (moderation_secret), not a
--    plain or salted public hash: an email address is guessable, so an
--    unkeyed hash of one is as good as the address to anyone who reads it,
--    while the keyed one says nothing without the key. The key lives in the
--    database because the hook and the trigger run there, readable only by
--    the functions that own it (never by the API roles). Lifting a ban
--    deletes its hash. A ban outlives its account (user_id set null when the
--    account is deleted), so a ban with "delete the account" still refuses
--    the address.
--
-- 3. A sign-up block list of email domains (signup_blocked_domains), for
--    disposable providers and the like: an address at a listed domain or
--    under it is refused where a new account would be made, and as an
--    account's new email. Accounts already at a listed domain keep working.
--
-- 4. The moderation log (moderation_actions): who did what to an account or
--    an endpoint, when, the category, the reason in staff's own words and
--    the report it came from. Staff only; the owner gets the statement of
--    reasons, never this row. The Moderation page reads the current state
--    from users and endpoints and the who and why from here.
--
-- 5. Staff notes on an account (account_notes): staff only, never shown to
--    the user, audited without their text.
--
-- 6. Endpoints staff turn off from the operations center carry the reason
--    'staff', apart from a report's 'abuse', so each is undone only by the
--    path that made it.
--
-- 7. Reports recorded by staff (abuse_reports.source 'staff'): deleting an
--    endpoint from the account page while keeping its latest requests as
--    evidence opens a report for that evidence and resolves it, so the
--    evidence follows the reports' rules (00114).
-- 8. A report's action counts as standing through a suspension only when
--    that report made it, now that staff and other reports suspend too.
--
-- Everything is service-role only. Re-runnable. Apply in autocommit mode.
-- ============================================================================


-- 1. Timeouts ----------------------------------------------------------------
-- Nullable without a default: adding it only changes the catalog.

alter table public.users add column if not exists suspended_until timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_suspended_until') then
    alter table public.users
      add constraint users_suspended_until
      check (suspended_until is null or suspended_at is not null)
      not valid;
  end if;
end;
$$;

alter table public.users validate constraint users_suspended_until;

-- What a suspension is for and where it was decided, one row per suspended
-- account, written in the same transaction as the suspension and deleted
-- when it is lifted: the moderation category (or the report's kind), and
-- the report it came from (null: staff on the account's page). The timeout
-- job copies the category onto the row it leaves when a timeout ends, so
-- whether the owner is told goes by the timeout that ended (child sexual
-- abuse: never), not by whichever history row came last; a report lifts
-- only a suspension a report made. Not on users, whose own row the account
-- can read, so the person never learns the category this way. Service role
-- only. A suspension from before 00116 has no row. (An earlier draft of this
-- file kept the category on users; a database that ran it loses the column,
-- and only such a database takes the lock to drop it.)
do $$
begin
  if exists (select 1 from pg_attribute
              where attrelid = 'public.users'::regclass
                and attname = 'suspension_category' and not attisdropped) then
    alter table public.users drop constraint if exists users_suspension_category;
    alter table public.users drop column suspension_category;
  end if;
end;
$$;
create table if not exists public.account_suspensions (
  user_id   uuid primary key references public.users(id) on delete cascade,
  category  text check (category is null or char_length(category) <= 32),
  report_id uuid references public.abuse_reports(id) on delete set null
);

create index if not exists account_suspensions_report
  on public.account_suspensions (report_id) where report_id is not null;

alter table public.account_suspensions enable row level security;
revoke all on table public.account_suspensions from public, anon, authenticated;
grant select on table public.account_suspensions to service_role;

-- Suspended accounts for the Moderation page, and timeouts that end for the
-- job. A failed earlier run can leave either invalid; dropped and built
-- again.
do $$
begin
  if exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
     where c.relname in ('users_suspended', 'users_suspended_until') and not i.indisvalid
  ) then
    drop index if exists public.users_suspended;
    drop index if exists public.users_suspended_until;
  end if;
end;
$$;

create index concurrently if not exists users_suspended
  on public.users (suspended_at) where suspended_at is not null;
create index concurrently if not exists users_suspended_until
  on public.users (suspended_until) where suspended_until is not null;


-- Endpoints staff turn off from the operations center ------------------------
-- disabled_reason 'staff', apart from a report's 'abuse': each is undone only
-- by the path that made it, so a report's "turn back on" never lifts what
-- staff decided on the endpoint's page, nor the reverse. Checked against the
-- constraint's text, so a second run does not take the table's lock again.

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'endpoints_disabled_reason'
       and pg_get_constraintdef(oid) like '%staff%'
  ) then
    alter table public.endpoints
      drop constraint if exists endpoints_disabled_reason,
      add constraint endpoints_disabled_reason
      check ((disabled_at is null and disabled_reason is null)
          or (disabled_at is not null and disabled_reason in ('abuse', 'staff', 'suspended')))
      not valid;
  end if;
end;
$$;

alter table public.endpoints validate constraint endpoints_disabled_reason;

-- A staff or report delete under way. Begun under the endpoint's row lock
-- with its turning off (ops_begin_endpoint_delete()), it keeps any path from
-- turning the endpoint back on while its rows go; a failed delete marks it
-- failed, which frees turning on again, and a process that stopped half way
-- frees it after 30 minutes. The report that holds the evidence kept for the
-- delete stays on it, so trying again keeps the evidence under that report
-- rather than opening a second one. Goes with the endpoint.
create table if not exists public.endpoint_deletions (
  endpoint_id        uuid primary key references public.endpoints(id) on delete cascade,
  started_at         timestamptz not null default now(),
  failed_at          timestamptz,
  evidence_report_id uuid references public.abuse_reports(id) on delete set null
);

create index if not exists endpoint_deletions_report
  on public.endpoint_deletions (evidence_report_id) where evidence_report_id is not null;

alter table public.endpoint_deletions enable row level security;
revoke all on table public.endpoint_deletions from public, anon, authenticated;
grant select, update on table public.endpoint_deletions to service_role;


-- 2. Bans --------------------------------------------------------------------

-- One row: the key of the ban hashes. No role but the owner reads it.
create table if not exists public.moderation_secret (
  id  boolean primary key default true check (id),
  key bytea not null check (octet_length(key) >= 32)
);

alter table public.moderation_secret enable row level security;
revoke all on table public.moderation_secret from public, anon, authenticated, service_role;

insert into public.moderation_secret (key)
values (extensions.gen_random_bytes(32))
on conflict (id) do nothing;

create table if not exists public.banned_emails (
  id         uuid primary key default gen_random_uuid(),
  email_hash bytea not null,
  -- The banned account, until it is deleted. One row per account, so two
  -- accounts whose addresses normalise alike (Gmail dots, +tags) each keep
  -- their own ban, and lifting one leaves the other's in force.
  user_id    uuid references public.users(id) on delete set null,
  category   text,
  reason     text check (reason is null or char_length(reason) <= 2000),
  staff_id   uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.banned_emails drop constraint if exists banned_emails_email_hash_key;
create unique index if not exists banned_emails_hash_user
  on public.banned_emails (email_hash, user_id);
create index if not exists banned_emails_user
  on public.banned_emails (user_id) where user_id is not null;

alter table public.banned_emails enable row level security;
revoke all on table public.banned_emails from public, anon, authenticated;
grant select, insert, update, delete on table public.banned_emails to service_role;


-- 3. Sign-up block list ------------------------------------------------------

create table if not exists public.signup_blocked_domains (
  domain     text primary key
             check (char_length(domain) between 3 and 253
                    and domain = lower(domain)
                    and domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  reason     text check (reason is null or char_length(reason) <= 500),
  staff_id   uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.signup_blocked_domains enable row level security;
revoke all on table public.signup_blocked_domains from public, anon, authenticated;
grant select, insert, update, delete on table public.signup_blocked_domains to service_role;


-- 4. The moderation log ------------------------------------------------------

create table if not exists public.moderation_actions (
  id          bigint generated always as identity primary key,
  -- The account acted on, or the endpoint's owner.
  user_id     uuid references public.users(id) on delete set null,
  endpoint_id uuid references public.endpoints(id) on delete set null,
  -- The endpoint's slug, kept after the endpoint is deleted.
  slug        text check (slug is null or char_length(slug) <= 64),
  action      text not null check (action in (
                'suspend', 'timeout', 'ban', 'change', 'lift', 'unban', 'timeout_ended',
                'turn_off', 'turn_on', 'delete_endpoint', 'delete_account', 'repair')),
  category    text check (category is null or char_length(category) <= 32),
  reason      text check (reason is null or char_length(reason) <= 2000),
  -- A timeout's end.
  until       timestamptz,
  report_id   uuid references public.abuse_reports(id) on delete set null,
  -- Null when the system acted (a timeout that ended).
  staff_id    uuid references public.users(id) on delete set null,
  -- Whether the owner was emailed; null while an email is still to go
  -- (a timeout that ended, which the web app tells the owner about).
  owner_emailed boolean default false,
  created_at  timestamptz not null default now()
);

alter table public.moderation_actions alter column owner_emailed set default false;

-- A timeout's end notice (owner_emailed null) is claimed by one web process
-- until notice_claimed_until, so a process that stops mid-way leaves it to
-- the next once the claim runs out. notice_sending_at is set just before the
-- email goes: a claim that ran out after it is never sent again (the email
-- may have gone), only reported, so nobody gets it twice.
alter table public.moderation_actions add column if not exists notice_claimed_until timestamptz;
alter table public.moderation_actions add column if not exists notice_sending_at timestamptz;

create index if not exists moderation_actions_user
  on public.moderation_actions (user_id, created_at desc) where user_id is not null;
create index if not exists moderation_actions_endpoint
  on public.moderation_actions (endpoint_id, created_at desc) where endpoint_id is not null;
create index if not exists moderation_actions_slug
  on public.moderation_actions (slug, created_at desc) where slug is not null;
create index if not exists moderation_actions_unsent
  on public.moderation_actions (created_at) where owner_emailed is null;
create index if not exists moderation_actions_report
  on public.moderation_actions (report_id) where report_id is not null;
create index if not exists moderation_actions_staff
  on public.moderation_actions (staff_id) where staff_id is not null;

alter table public.moderation_actions enable row level security;
revoke all on table public.moderation_actions from public, anon, authenticated;
grant select, insert, update on table public.moderation_actions to service_role;

-- On each suspension, the log row that made it what it is now, written in
-- the transaction that changed it: the Moderation page and the account page
-- name the action behind the current state by this, never by which log row
-- is newest (a report's row can land after a later change). And a ban that
-- also deletes the account marks the deletion under way (deleting_at), in
-- the ban's own transaction, so a lift made meanwhile is refused rather than
-- lifting a ban whose account is about to go (cleared when the deletion
-- fails; a deletion that stopped half way frees the lift after 30 minutes).
alter table public.account_suspensions
  add column if not exists log_id bigint references public.moderation_actions(id) on delete set null;
alter table public.account_suspensions add column if not exists deleting_at timestamptz;
create index if not exists account_suspensions_log
  on public.account_suspensions (log_id) where log_id is not null;

-- Suspensions a report made before this migration have no row, so nothing
-- would know their category: one for child sexual abuse would then be
-- lifted with an email to a person who was never told of it. They get a
-- row naming the report that made the suspension: the one its audit event
-- names (written just after it), else one acted on as it began, else the
-- newest acted on. The category is child sexual abuse when any report of
-- it was acted on for the account, whichever report suspended it, else
-- that report's kind.
insert into public.account_suspensions (user_id, category, report_id)
select u.id,
       case when exists (select 1 from public.abuse_reports c
                          where c.user_id = u.id and c.kind = 'csam' and c.acted_at is not null)
            then 'csam' else left(r.kind, 32) end,
       r.id
  from public.users u
  cross join lateral (
    select x.id, x.kind from public.abuse_reports x
     where x.user_id = u.id and x.target = 'endpoint' and x.acted_at is not null
     order by exists (select 1 from public.audit_events ae
                       where ae.action = 'ops.account_suspended'
                         and ae.target_user_id = u.id
                         and ae.occurred_at >= u.suspended_at
                         and ae.metadata->>'reportId' = x.id::text) desc,
              (x.acted_at = u.suspended_at) desc,
              x.created_at desc, x.id desc
     limit 1
  ) r
 where u.suspended_at is not null
on conflict (user_id) do nothing;


-- 5. Staff notes -------------------------------------------------------------

create table if not exists public.account_notes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users(id) on delete cascade,
  author_id  uuid references public.users(id) on delete set null,
  body       text not null check (char_length(btrim(body)) between 1 and 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists account_notes_user
  on public.account_notes (user_id, created_at desc);
create index if not exists account_notes_author
  on public.account_notes (author_id) where author_id is not null;

alter table public.account_notes enable row level security;
revoke all on table public.account_notes from public, anon, authenticated;
grant select, insert, update, delete on table public.account_notes to service_role;


-- 7. Reports recorded by staff -----------------------------------------------

alter table public.abuse_reports drop constraint if exists abuse_reports_source_check;
alter table public.abuse_reports
  add constraint abuse_reports_source_check
  check (source in ('form', 'flag', 'reputation', 'email', 'staff'))
  not valid;
alter table public.abuse_reports validate constraint abuse_reports_source_check;


-- Functions ------------------------------------------------------------------

-- An email address as a person controls it: lower case, no +tag, the
-- domain without a trailing dot, and Gmail's dots (which Gmail ignores)
-- removed, so a ban is not undone by user+1@ or u.s.e.r@gmail.com.
create or replace function public.moderation_normalize_email(p_email text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_email  text := lower(btrim(coalesce(p_email, '')));
  v_local  text;
  v_domain text;
begin
  if position('@' in v_email) = 0 then
    return v_email;
  end if;
  v_local := substring(v_email from '^(.*)@[^@]*$');
  v_domain := rtrim(substring(v_email from '@([^@]*)$'), '.');
  if position('+' in v_local) > 1 then
    v_local := split_part(v_local, '+', 1);
  end if;
  if v_domain in ('gmail.com', 'googlemail.com') then
    v_local := replace(v_local, '.', '');
    v_domain := 'gmail.com';
  end if;
  return v_local || '@' || v_domain;
end;
$$;

revoke all on function public.moderation_normalize_email(text) from public, anon, authenticated;
grant execute on function public.moderation_normalize_email(text) to service_role;

-- The ban hash of an address. Only functions that run as the owner call it.
create or replace function public.moderation_email_hash(p_email text)
returns bytea
language sql
stable
security definer
set search_path = ''
as $$
  select extensions.hmac(
           convert_to(public.moderation_normalize_email(p_email), 'UTF8'),
           s.key,
           'sha256')
    from public.moderation_secret s
$$;

revoke all on function public.moderation_email_hash(text) from public, anon, authenticated, service_role;

-- Why a new account at this address is refused: 'banned' (a banned
-- person's address), 'blocked_domain' (the domain, or one it is under, is
-- on the sign-up block list), or null.
create or replace function public.signup_email_refusal(p_email text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_domain   text;
  v_suffixes text[] := '{}';
  v_labels   text[];
  i          integer;
begin
  if p_email is null or btrim(p_email) = '' then
    return null;
  end if;
  if exists (select 1 from public.banned_emails b
              where b.email_hash = public.moderation_email_hash(p_email)) then
    return 'banned';
  end if;
  v_domain := rtrim(substring(lower(btrim(p_email)) from '@([^@]*)$'), '.');
  if v_domain is null or v_domain = '' then
    return null;
  end if;
  -- The domain and every domain it is under, each a lookup on the key.
  v_labels := string_to_array(v_domain, '.');
  for i in 1 .. coalesce(array_length(v_labels, 1), 0) - 1 loop
    v_suffixes := v_suffixes || array_to_string(v_labels[i:], '.');
  end loop;
  if exists (select 1 from public.signup_blocked_domains d where d.domain = any(v_suffixes)) then
    return 'blocked_domain';
  end if;
  return null;
end;
$$;

revoke all on function public.signup_email_refusal(text) from public, anon, authenticated;
grant execute on function public.signup_email_refusal(text) to service_role;

-- 00072's hook, refusing banned addresses and blocked domains too. Every
-- earlier check is kept as it was.
create or replace function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  email_domain text;
  v_refusal    text;
begin
  email_domain := rtrim(
    substring(lower(btrim(coalesce(event #>> '{user,email}', ''))) from '@([^@]*)$'),
    '.'
  );
  if email_domain = 'mailhooks.cc' or email_domain like '%.mailhooks.cc' then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Addresses at mailhooks.cc cannot be used for an account. Sign up with your own email address.'
      )
    );
  end if;
  if exists (
    select 1 from public.inbound_domains d
     where d.domain = email_domain and d.status = 'verified'
  ) then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Addresses at a domain that receives mail through mailhooks.cc cannot be used for an account. Sign up with another email address.'
      )
    );
  end if;
  v_refusal := public.signup_email_refusal(event #>> '{user,email}');
  if v_refusal = 'banned' then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'This email address cannot be used for a new account. If you think this is a mistake, write to support@webhooks.cc.'
      )
    );
  elsif v_refusal = 'blocked_domain' then
    return jsonb_build_object(
      'error', jsonb_build_object(
        'http_code', 403,
        'message', 'Addresses at ' || email_domain || ' cannot be used for an account. Sign up with another email address.'
      )
    );
  end if;
  return '{}'::jsonb;
end;
$$;

comment on function public.hook_before_user_created(jsonb) is
  'GoTrue before-user-created hook: refuses accounts at the capture domain (00052), at customers'' inbound domains (00072), and banned addresses and blocked domains (00116).';

revoke execute on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;

-- 00072's trigger, refusing a change to a banned address or a blocked
-- domain too, which the hook never sees.
create or replace function public.refuse_readable_account_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_address text;
  v_domain  text;
  v_refusal text;
begin
  v_address := new.email;
  if v_address is null or btrim(v_address) = '' or v_address is not distinct from old.email then
    return new;
  end if;
  v_domain := rtrim(substring(lower(btrim(v_address)) from '@([^@]*)$'), '.');
  if v_domain = 'mailhooks.cc' or v_domain like '%.mailhooks.cc' or exists (
    select 1 from public.inbound_domains d
     where d.domain = v_domain and d.status = 'verified'
  ) then
    raise exception 'Addresses at % cannot be used for an account', v_domain
      using errcode = '23514';
  end if;
  v_refusal := public.signup_email_refusal(v_address);
  if v_refusal = 'banned' then
    raise exception 'This address cannot be used for an account'
      using errcode = '23514';
  elsif v_refusal = 'blocked_domain' then
    raise exception 'Addresses at % cannot be used for an account', v_domain
      using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function public.refuse_readable_account_email() from public, anon, authenticated;

-- The trigger from 00072 already runs this function; replacing the body is enough.

-- 00114's turning off and on, with staff's own reason. Turning off for a
-- report or by staff takes over an endpoint off only for its account's
-- suspension, so lifting the suspension leaves it off; one off for the other
-- reason is left as it is (unchanged). Turning on undoes only its own reason,
-- and nothing turns on an endpoint whose delete is under way.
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
    update public.endpoints
       set disabled_at = coalesce(disabled_at, now()), disabled_reason = p_reason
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
         disabled_reason = case when u.suspended_at is null then null else 'suspended' end
    from (select ep.id, us.suspended_at
            from public.endpoints ep
            left join public.users us on us.id = ep.user_id
           where ep.id = p_endpoint_id) u
   where e.id = u.id and e.disabled_reason = p_reason
     and not (p_reason = 'suspended' and u.suspended_at is not null);
  return found;
end;
$$;

revoke all on function public.ops_set_endpoint_disabled(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.ops_set_endpoint_disabled(uuid, boolean, text) to service_role;

-- 00114's suspension, now also ending a timeout when it is lifted, by
-- whatever path: a lifted suspension never leaves an end behind. A banned
-- account is not lifted here (raises account_banned, so nothing changes,
-- GoTrue included, in a release from before 00116 too): only
-- ops_moderate_account() lifts a ban, deleting its hash first. Suspending
-- answers as before plus suspended_through, the moment the suspension was
-- made: what ran before it (live shares) is what the suspension stops.
create or replace function public.ops_set_account_suspended(p_user_id uuid, p_suspended boolean)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_endpoint uuid;
  v_changed  integer := 0;
begin
  -- No key update: it serializes with captures and turning on, but leaves
  -- foreign-key checks (evidence copies, team-billed captures) free, which
  -- would otherwise deadlock with the endpoint locks below.
  perform 1 from public.users where id = p_user_id for no key update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_suspended and exists (select 1 from public.staff s where s.user_id = p_user_id) then
    return jsonb_build_object('status', 'staff');
  end if;
  if not p_suspended and exists (select 1 from public.banned_emails b where b.user_id = p_user_id) then
    raise exception 'account_banned' using errcode = 'P0001';
  end if;

  if p_suspended then
    update public.users set suspended_at = now()
     where id = p_user_id and suspended_at is null;
    if not found then
      return jsonb_build_object('status', 'unchanged');
    end if;
    for v_endpoint in
      select e.id from public.endpoints e
       where e.user_id = p_user_id and e.disabled_at is null
       for no key update
    loop
      if public.ops_set_endpoint_disabled(v_endpoint, true, 'suspended') then
        v_changed := v_changed + 1;
      end if;
    end loop;
    -- Signed out everywhere: GoTrue refuses an access token whose session
    -- is gone. A database that does not let this role touch auth.sessions
    -- still has the ban and the app's own checks.
    begin
      delete from auth.sessions where user_id = p_user_id;
    exception when insufficient_privilege then
      raise warning 'auth.sessions not cleared for a suspended account';
    end;
    return jsonb_build_object('status', 'ok', 'endpoints', v_changed,
                              'suspended_through', clock_timestamp());
  else
    update public.users set suspended_at = null, suspended_until = null
     where id = p_user_id and suspended_at is not null;
    if not found then
      return jsonb_build_object('status', 'unchanged');
    end if;
    delete from public.account_suspensions where user_id = p_user_id;
    update public.endpoints
       set disabled_at = null, disabled_reason = null
     where user_id = p_user_id and disabled_reason = 'suspended';
    get diagnostics v_changed = row_count;
  end if;
  return jsonb_build_object('status', 'ok', 'endpoints', v_changed);
end;
$$;

revoke all on function public.ops_set_account_suspended(uuid, boolean) from public, anon, authenticated;
grant execute on function public.ops_set_account_suspended(uuid, boolean) to service_role;

-- 00114's action on an open report, now writing its log row (with staff's
-- p_reason and p_staff_id) and, for a suspension, what the suspension is
-- for (the report's kind) and that log row on the account, all in the same
-- transaction, so the log's order is the order of the changes. Answers as
-- before, plus log_id (and suspended_through for a suspension). A release
-- from before 00116 calls it with the first two arguments.
drop function if exists public.ops_act_on_report(uuid, text);
create or replace function public.ops_act_on_report(
  p_report_id uuid,
  p_action    text,
  p_staff_id  uuid default null,
  p_reason    text default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report public.abuse_reports%rowtype;
  v_result jsonb := jsonb_build_object('status', 'ok');
  v_log    bigint;
begin
  if p_action not in ('turn_off', 'suspend', 'delete') then
    raise exception 'invalid action: %', p_action using errcode = '22023';
  end if;
  select * into v_report from public.abuse_reports
   where id = p_report_id and target = 'endpoint';
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_report.status <> 'open' then
    return jsonb_build_object('status', 'not_open');
  end if;

  if p_action = 'suspend' then
    if v_report.user_id is null then
      return jsonb_build_object('status', 'no_account');
    end if;
    v_result := public.ops_set_account_suspended(v_report.user_id, true);
    if v_result->>'status' <> 'ok' then
      return v_result;
    end if;
    insert into public.moderation_actions (user_id, action, category, reason, report_id, staff_id)
    values (v_report.user_id, 'suspend', left(v_report.kind, 32), left(p_reason, 2000),
            v_report.id, p_staff_id)
    returning id into v_log;
    insert into public.account_suspensions (user_id, category, report_id, log_id)
    values (v_report.user_id, left(v_report.kind, 32), v_report.id, v_log)
    on conflict (user_id) do update
      set category = excluded.category, report_id = excluded.report_id,
          log_id = excluded.log_id, deleting_at = null;
    v_result := v_result || jsonb_build_object('log_id', v_log);
  elsif v_report.endpoint_id is null then
    return jsonb_build_object('status', 'no_endpoint');
  elsif p_action = 'turn_off' then
    if not public.ops_set_endpoint_disabled(v_report.endpoint_id, true, 'abuse') then
      return jsonb_build_object('status', 'unchanged');
    end if;
    insert into public.moderation_actions
      (user_id, endpoint_id, slug, action, category, reason, report_id, staff_id)
    select e.user_id, e.id, e.slug, 'turn_off', left(v_report.kind, 32), left(p_reason, 2000),
           v_report.id, p_staff_id
      from public.endpoints e where e.id = v_report.endpoint_id
    returning id into v_log;
    v_result := v_result || jsonb_build_object('log_id', v_log);
  else
    perform 1 from public.endpoints where id = v_report.endpoint_id for update;
    if not found then
      return jsonb_build_object('status', 'no_endpoint');
    end if;
  end if;

  update public.abuse_reports
     set acted_at = coalesce(acted_at, now()),
         endpoint_deleted_at = case when p_action = 'delete'
                                    then coalesce(endpoint_deleted_at, now())
                                    else endpoint_deleted_at end
   where id = p_report_id and status = 'open';
  if not found then
    -- Resolved meanwhile: undo what this did.
    raise exception 'report_not_open' using errcode = 'P0001';
  end if;
  return v_result;
end;
$$;

revoke all on function public.ops_act_on_report(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.ops_act_on_report(uuid, text, uuid, text) to service_role;

-- Staff moderate an account from the operations center, in one transaction
-- with its log row.
--   'suspend'  until lifted; on a timed-out account, makes it indefinite.
--   'timeout'  until p_until; on a suspended or timed-out account, moves the
--              end (or sets one).
--   'ban'      until lifted, and the address's hash goes on the ban list;
--              with p_delete, the account's deletion is marked as under way
--              (account_suspensions.deleting_at), and lifts are refused
--              ('deleting') until it fails (ops_end_account_deleting()) or
--              30 minutes pass.
--   'lift'     ends the suspension, and a ban with it (its hash first). A
--              lift from a report (p_report_id) lifts only a suspension a
--              report made: it is refused under the account's lock while a
--              ban stands ('banned', so a ban made after the report's page
--              was loaded stands) or when staff made or last changed the
--              suspension on the account's page ('not_from_report').
-- A banned account is only lifted: suspending or timing it out would
-- quietly keep its hash, so it is refused ('banned'). Every action but a
-- lift records its category, report (none from the account's page) and log
-- row in account_suspensions.
-- Answers {status: 'ok' | 'unchanged' | 'not_found' | 'staff' | 'banned'
-- | 'deleting' | 'not_suspended' | 'not_from_report' | 'invalid_until',
-- endpoints, suspended (whether this call started the suspension),
-- suspended_through (when it did: see ops_set_account_suspended()),
-- was_until, until, was_category (the category of the suspension it lifted
-- or changed, which decides whether the owner may be told), logged (the
-- log row's action), log_id}.
-- A suspension for child sexual abuse keeps that category through later
-- changes and a ban, whatever category they name: the person was never
-- told of it, so neither a statement about the change nor a later lift or
-- timeout's end may tell them.
drop function if exists public.ops_moderate_account(uuid, text, timestamptz, text, text, uuid, uuid);
create or replace function public.ops_moderate_account(
  p_user_id   uuid,
  p_action    text,
  p_until     timestamptz,
  p_category  text,
  p_reason    text,
  p_staff_id  uuid,
  p_report_id uuid default null,
  p_delete    boolean default false
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user      record;
  v_banned    boolean;
  v_ban_category text;
  v_was       record;
  v_result    jsonb;
  v_until     timestamptz;
  v_started   boolean := false;
  v_endpoints integer := 0;
  v_logged    text := p_action;
  v_email     text;
  v_log       bigint;
  v_category  text;
begin
  if p_action not in ('suspend', 'timeout', 'ban', 'lift') then
    raise exception 'invalid action: %', p_action using errcode = '22023';
  end if;
  select u.id, u.suspended_at, u.suspended_until into v_user
    from public.users u where u.id = p_user_id for no key update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if p_action <> 'lift' and exists (select 1 from public.staff s where s.user_id = p_user_id) then
    return jsonb_build_object('status', 'staff');
  end if;
  select b.category into v_ban_category
    from public.banned_emails b where b.user_id = p_user_id
   order by b.created_at desc limit 1;
  v_banned := found;
  select a.category, a.report_id, a.deleting_at into v_was
    from public.account_suspensions a where a.user_id = p_user_id;

  if p_action = 'lift' then
    if v_was.deleting_at is not null and v_was.deleting_at > now() - interval '30 minutes' then
      return jsonb_build_object('status', 'deleting');
    end if;
    if p_report_id is not null then
      if v_banned then
        return jsonb_build_object('status', 'banned');
      end if;
      if exists (select 1 from public.account_suspensions a
                  where a.user_id = p_user_id and a.report_id is null) then
        return jsonb_build_object('status', 'not_from_report');
      end if;
    end if;
    -- The ban's hash first: ops_set_account_suspended() refuses a banned
    -- account, so only this lifts a ban.
    delete from public.banned_emails where user_id = p_user_id;
    if v_user.suspended_at is null then
      -- A ban without a suspension (a row written by hand): its hash goes
      -- all the same.
      if not v_banned then
        return jsonb_build_object('status', 'not_suspended');
      end if;
      v_logged := 'unban';
    else
      v_result := public.ops_set_account_suspended(p_user_id, false);
      v_endpoints := coalesce((v_result->>'endpoints')::integer, 0);
      if v_banned then
        v_logged := 'unban';
      end if;
    end if;
    insert into public.moderation_actions (user_id, action, category, reason, report_id, staff_id)
    values (p_user_id, v_logged, p_category, p_reason, p_report_id, p_staff_id)
    returning id into v_log;
    return jsonb_build_object(
      'status', 'ok', 'endpoints', v_endpoints, 'suspended', false,
      'was_until', v_user.suspended_until, 'until', null,
      'was_category', coalesce(v_was.category, v_ban_category),
      'logged', v_logged, 'log_id', v_log);
  end if;

  if v_banned then
    return jsonb_build_object('status', 'banned');
  end if;
  if p_action = 'timeout' then
    -- At least a minute ahead, at most a year: a longer one is a suspension.
    if p_until is null or p_until < now() + interval '1 minute'
       or p_until > now() + interval '366 days' then
      return jsonb_build_object('status', 'invalid_until');
    end if;
    v_until := p_until;
  end if;
  v_category := case when v_user.suspended_at is not null and v_was.category = 'csam'
                     then 'csam' else left(p_category, 32) end;

  if v_user.suspended_at is null then
    v_result := public.ops_set_account_suspended(p_user_id, true);
    if v_result->>'status' <> 'ok' then
      return v_result;
    end if;
    v_started := true;
    v_endpoints := coalesce((v_result->>'endpoints')::integer, 0);
  elsif p_action <> 'ban' and v_user.suspended_until is not distinct from v_until then
    return jsonb_build_object('status', 'unchanged');
  else
    v_logged := case when p_action = 'ban' then 'ban' else 'change' end;
  end if;

  update public.users set suspended_until = v_until where id = p_user_id;

  if p_action = 'ban' then
    select au.email into v_email from auth.users au where au.id = p_user_id;
    v_email := coalesce(v_email, (select u.email from public.users u where u.id = p_user_id));
    if v_email is not null and btrim(v_email) <> '' then
      insert into public.banned_emails (email_hash, user_id, category, reason, staff_id)
      values (public.moderation_email_hash(v_email), p_user_id, v_category, p_reason, p_staff_id)
      on conflict (email_hash, user_id) do update
        set category = excluded.category,
            reason = excluded.reason, staff_id = excluded.staff_id, created_at = now();
    end if;
  end if;

  if v_started then
    v_logged := p_action;
  end if;
  insert into public.moderation_actions (user_id, action, category, reason, until, report_id, staff_id)
  values (p_user_id, v_logged, p_category, p_reason, v_until, p_report_id, p_staff_id)
  returning id into v_log;
  insert into public.account_suspensions (user_id, category, report_id, log_id, deleting_at)
  values (p_user_id, v_category, p_report_id, v_log,
          case when p_action = 'ban' and coalesce(p_delete, false) then now() end)
  on conflict (user_id) do update
    set category = excluded.category, report_id = excluded.report_id,
        log_id = excluded.log_id, deleting_at = excluded.deleting_at;

  return jsonb_build_object(
    'status', 'ok', 'endpoints', v_endpoints, 'suspended', v_started,
    'suspended_through', v_result->'suspended_through',
    'was_until', v_user.suspended_until, 'until', v_until,
    'was_category', case when v_user.suspended_at is not null then v_was.category end,
    'logged', v_logged, 'log_id', v_log);
end;
$$;

revoke all on function public.ops_moderate_account(uuid, text, timestamptz, text, text, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.ops_moderate_account(uuid, text, timestamptz, text, text, uuid, uuid, boolean) to service_role;

-- A ban's deletion of its account failed: lifting is allowed again.
create or replace function public.ops_end_account_deleting(p_user_id uuid)
returns void
language sql
security definer set search_path = ''
as $$
  update public.account_suspensions set deleting_at = null
   where user_id = p_user_id and deleting_at is not null
$$;

revoke all on function public.ops_end_account_deleting(uuid) from public, anon, authenticated;
grant execute on function public.ops_end_account_deleting(uuid) to service_role;

-- Lifts the bans of addresses whose accounts are gone (or any ban) by id.
-- Whether it was there.
create or replace function public.ops_lift_ban(p_ban_id uuid, p_reason text, p_staff_id uuid)
returns boolean
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user uuid;
begin
  delete from public.banned_emails where id = p_ban_id returning user_id into v_user;
  if not found then
    return false;
  end if;
  insert into public.moderation_actions (user_id, action, reason, staff_id)
  values (v_user, 'unban', p_reason, p_staff_id);
  return true;
end;
$$;

revoke all on function public.ops_lift_ban(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.ops_lift_ban(uuid, text, uuid) to service_role;

-- Staff turn an endpoint off or back on from the operations center, with
-- its log row. Off and on use the reason 'staff': lifting a suspension
-- leaves it off, a report's turning on leaves it off, and this turns on
-- only what staff turned off here (never a report's takedown). The log
-- row's id when it changed, else null. (An earlier draft took a report id
-- it never used.)
drop function if exists public.ops_moderate_endpoint(uuid, boolean, text, text, uuid, uuid);
create or replace function public.ops_moderate_endpoint(
  p_endpoint_id uuid,
  p_off         boolean,
  p_category    text,
  p_reason      text,
  p_staff_id    uuid
)
returns bigint
language plpgsql
security definer set search_path = ''
as $$
declare
  v_endpoint record;
  v_log      bigint;
begin
  select e.id, e.user_id, e.slug into v_endpoint
    from public.endpoints e where e.id = p_endpoint_id;
  if not found then
    return null;
  end if;
  if not public.ops_set_endpoint_disabled(p_endpoint_id, p_off, 'staff') then
    return null;
  end if;
  insert into public.moderation_actions (user_id, endpoint_id, slug, action, category, reason, staff_id)
  values (v_endpoint.user_id, v_endpoint.id, v_endpoint.slug,
          case when p_off then 'turn_off' else 'turn_on' end,
          p_category, p_reason, p_staff_id)
  returning id into v_log;
  return v_log;
end;
$$;

revoke all on function public.ops_moderate_endpoint(uuid, boolean, text, text, uuid) from public, anon, authenticated;
grant execute on function public.ops_moderate_endpoint(uuid, boolean, text, text, uuid) to service_role;

-- Ends the timeouts whose end has come (up to p_limit, oldest first), with
-- a row each for the web app, which tells the owner. Run by the
-- account-timeouts job every minute. The accounts whose timeout ended.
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
    -- The category of the timeout that ended, which decides whether the
    -- owner is told: read in its own statement once the account is locked,
    -- so a change committed meanwhile is seen.
    select a.category into v_category
      from public.account_suspensions a where a.user_id = v_user.id;
    perform public.ops_set_account_suspended(v_user.id, false);
    insert into public.moderation_actions (user_id, action, category, until, owner_emailed)
    values (v_user.id, 'timeout_ended', v_category, v_user.suspended_until, null);
    return next v_user.id;
  end loop;
end;
$$;

revoke all on function public.ops_end_timeouts(integer) from public, anon, authenticated;
grant execute on function public.ops_end_timeouts(integer) to service_role;

-- Claims timeout-end notices for one web process (up to p_limit, oldest
-- first, from the last two days) until p_claim_seconds from now: those not
-- yet emailed whose earlier claim, if any, ran out. A claim that ran out
-- after its email started (notice_sending_at) comes back too, for the web
-- app to settle without sending again. Each row comes with its claim's end
-- (claimed_until), which the web app names in every write it makes under
-- the claim, so a process whose claim ran out and was taken over changes
-- nothing. A notice older than two days that nobody holds is settled as
-- not emailed: telling the owner then would be news of nothing.
drop function if exists public.ops_claim_timeout_notices(integer, integer);
create function public.ops_claim_timeout_notices(
  p_limit         integer default 50,
  p_claim_seconds integer default 300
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
      order by c.created_at
      limit greatest(1, least(coalesce(p_limit, 50), 200))
        for update skip locked)
  returning m.id, m.user_id, m.category, m.notice_sending_at, m.notice_claimed_until
$$;

revoke all on function public.ops_claim_timeout_notices(integer, integer) from public, anon, authenticated;
grant execute on function public.ops_claim_timeout_notices(integer, integer) to service_role;

-- Starts sending a claimed timeout-end notice: 'ok' once notice_sending_at
-- is set under the claim (p_claimed_until), 'suspended' when the account is
-- suspended again, 'gone' when it is deleted, 'lost' when the claim is no
-- longer this process's. The account is read under a share lock, which a
-- suspension's lock waits for and which waits for a suspension under way,
-- so a suspension either comes first (and no notice starts) or after the
-- notice started.
create or replace function public.ops_start_timeout_notice(p_id bigint, p_claimed_until timestamptz)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user      uuid;
  v_suspended timestamptz;
begin
  select m.user_id into v_user from public.moderation_actions m where m.id = p_id;
  if not found then
    return 'lost';
  end if;
  if v_user is null then
    return 'gone';
  end if;
  select u.suspended_at into v_suspended from public.users u where u.id = v_user for share;
  if not found then
    return 'gone';
  end if;
  if v_suspended is not null then
    return 'suspended';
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

-- Where the app's suspensions and GoTrue's bans disagree:
--   'banned_not_suspended': GoTrue bans the account but users.suspended_at
--     is not set, so the operations center showed it as active.
--   'suspended_not_banned': suspended here but GoTrue lets it sign in (a
--     timeout whose end is less than two minutes away is left alone, since
--     GoTrue's ban may end a moment before the job lifts the suspension).
--   'ban_end_differs': both say restricted, but GoTrue's ban ends more than
--     two minutes from the timeout's end (seconds are rounded up and the
--     request takes time), or ends within 50 years for a suspension until
--     lifted (whose ban lasts a hundred), or lasts that long for a timeout.
-- p_user_id narrows it to one account.
create or replace function public.ops_moderation_mismatches(p_user_id uuid default null)
returns table (
  user_id         uuid,
  email           text,
  kind            text,
  banned_until    timestamptz,
  suspended_at    timestamptz,
  suspended_until timestamptz
)
language sql
stable
security definer set search_path = ''
as $$
  select u.id, u.email, 'banned_not_suspended', au.banned_until, u.suspended_at, u.suspended_until
    from auth.users au
    join public.users u on u.id = au.id
   where au.banned_until > now()
     and u.suspended_at is null
     and (p_user_id is null or au.id = p_user_id)
  union all
  select u.id, u.email, 'suspended_not_banned', au.banned_until, u.suspended_at, u.suspended_until
    from public.users u
    join auth.users au on au.id = u.id
   where u.suspended_at is not null
     and (au.banned_until is null or au.banned_until <= now())
     and (u.suspended_until is null or u.suspended_until > now() + interval '2 minutes')
     and (p_user_id is null or u.id = p_user_id)
  union all
  select u.id, u.email, 'ban_end_differs', au.banned_until, u.suspended_at, u.suspended_until
    from public.users u
    join auth.users au on au.id = u.id
   where u.suspended_at is not null
     and au.banned_until > now()
     and case when u.suspended_until is null
              then au.banned_until < now() + interval '50 years'
              else abs(extract(epoch from (au.banned_until - u.suspended_until))) > 120
          end
     and (u.suspended_until is null or u.suspended_until > now() + interval '2 minutes')
     and (p_user_id is null or u.id = p_user_id)
  order by 1
  limit 500
$$;

revoke all on function public.ops_moderation_mismatches(uuid) from public, anon, authenticated;
grant execute on function public.ops_moderation_mismatches(uuid) to service_role;

-- What the Moderation page shows beside each listed account and endpoint,
-- looked up per id so no list limit hides one:
--   accounts: the log row that made the suspension what it is
--     (account_suspensions.log_id, written with the change), and its report
--     (none from the account's page); for a suspension from before 00116,
--     which has neither, the newest report that acted on the account; and
--     how many endpoints the suspension keeps off;
--   endpoints: the newest log row that turned it off for its current reason
--     (a report's takedown is logged with the report, staff's without) since
--     it went off this time (an older takedown, undone since, is not this
--     one, so none is named until its row is there), and, for a report's
--     takedown, the newest report that acted on it.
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
           order by m.created_at desc, m.id desc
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

-- GoTrue's ban end for one account, for its page.
create or replace function public.ops_auth_banned_until(p_user_id uuid)
returns timestamptz
language sql
stable
security definer set search_path = ''
as $$
  select au.banned_until from auth.users au where au.id = p_user_id
$$;

revoke all on function public.ops_auth_banned_until(uuid) from public, anon, authenticated;
grant execute on function public.ops_auth_banned_until(uuid) to service_role;

-- The bans of an address whose account is gone, for staff answering an
-- appeal by email: the address is hashed here with the ban key and never
-- stored or returned. The bans' ids.
create or replace function public.ops_find_bans(p_email text)
returns setof uuid
language sql
stable
security definer set search_path = ''
as $$
  select b.id from public.banned_emails b
   where b.user_id is null
     and p_email is not null and btrim(p_email) <> ''
     and b.email_hash = public.moderation_email_hash(p_email)
   order by b.created_at desc
$$;

revoke all on function public.ops_find_bans(text) from public, anon, authenticated;
grant execute on function public.ops_find_bans(text) to service_role;

-- Begins deleting an endpoint (a report's delete, p_reason 'abuse', or
-- staff's, 'staff'): under its row lock, marks the delete under way
-- (endpoint_deletions) and turns it off, so no path turns it back on while
-- its rows go. One delete at a time: while another is under way (not
-- failed, under 30 minutes old) it answers 'busy', so two staff members
-- never each open an evidence report. Answers {status: 'ok' | 'gone' |
-- 'busy', turned_off (whether this turned it off), evidence_report_id (the
-- report holding evidence kept by an earlier try, to keep using)}.
create or replace function public.ops_begin_endpoint_delete(p_endpoint_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report uuid;
  v_off    boolean;
begin
  if p_reason not in ('abuse', 'staff') then
    raise exception 'invalid reason: %', p_reason using errcode = '22023';
  end if;
  perform 1 from public.endpoints where id = p_endpoint_id for no key update;
  if not found then
    return jsonb_build_object('status', 'gone');
  end if;
  if exists (select 1 from public.endpoint_deletions d
              where d.endpoint_id = p_endpoint_id and d.failed_at is null
                and d.started_at > now() - interval '30 minutes') then
    return jsonb_build_object('status', 'busy');
  end if;
  insert into public.endpoint_deletions (endpoint_id) values (p_endpoint_id)
  on conflict (endpoint_id) do update set started_at = now(), failed_at = null
  returning evidence_report_id into v_report;
  v_off := public.ops_set_endpoint_disabled(p_endpoint_id, true, p_reason);
  return jsonb_build_object('status', 'ok', 'turned_off', v_off, 'evidence_report_id', v_report);
end;
$$;

revoke all on function public.ops_begin_endpoint_delete(uuid, text) from public, anon, authenticated;
grant execute on function public.ops_begin_endpoint_delete(uuid, text) to service_role;

-- A delete stopped: turning the endpoint back on is allowed again, and a
-- new try keeps using the evidence's report.
create or replace function public.ops_fail_endpoint_delete(p_endpoint_id uuid)
returns void
language sql
security definer set search_path = ''
as $$
  update public.endpoint_deletions set failed_at = now()
   where endpoint_id = p_endpoint_id and failed_at is null
$$;

revoke all on function public.ops_fail_endpoint_delete(uuid) from public, anon, authenticated;
grant execute on function public.ops_fail_endpoint_delete(uuid) to service_role;

-- The moderation log is kept while its account or endpoint exists, so staff
-- see what came before. Once both are gone, a row is deleted when it is a
-- year old (a ban's address hash keeps its own row in banned_emails).
create or replace function public.moderation_log_cleanup(p_limit integer default 5000)
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_deleted integer;
begin
  delete from public.moderation_actions m
   where m.id in (
     select id from public.moderation_actions
      where user_id is null
        and endpoint_id is null
        and created_at < now() - interval '1 year'
      order by id
      limit greatest(p_limit, 1)
   );
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.moderation_log_cleanup(integer) from public, anon, authenticated;
grant execute on function public.moderation_log_cleanup(integer) to service_role;

-- 8. What a report's action counts as ------------------------------------------

-- 00114 and 00115 counted any suspension of the reported account as the
-- report's action still standing, which held when only reports suspended.
-- Staff now suspend and time out from the account's page, and another
-- report may too, so only a suspension this report made (or still answers
-- for, account_suspensions.report_id) counts. The rest of both functions is
-- unchanged.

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
                              join public.account_suspensions s on s.user_id = u.id
                             where u.id = a.user_id and u.suspended_at is not null
                               and s.report_id = a.id))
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

-- Whether statements to an account's owner are held back because of child
-- sexual abuse: the person is never told of a restriction for it, nor of
-- what follows from it. Held while the account is suspended for it, while
-- any endpoint of the account (or p_endpoint_id, read before a delete takes
-- it) is off under a staff takedown made for it, once an endpoint of the
-- account was deleted for it or while off for it (whatever category the
-- delete named: the restriction grew, it was not undone), and while a
-- report of it about the account or the endpoint is open or was resolved
-- as removed. A lifted or undone restriction, and a report resolved as
-- kept (which ops_resolve_endpoint_report() allows only once its action
-- was undone, or when there was none), hold nothing.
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
                                       and n.created_at > m.created_at))
      or exists (select 1 from public.endpoints e
                  cross join lateral (
                    select m.category from public.moderation_actions m
                     where m.endpoint_id = e.id and m.action = 'turn_off'
                       and m.created_at >= e.disabled_at
                     order by m.created_at desc, m.id desc
                     limit 1) t
                  where (e.user_id = p_user_id or e.id = p_endpoint_id)
                    and e.disabled_reason = 'staff' and t.category = 'csam')
$$;

revoke all on function public.ops_child_abuse_hold(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_child_abuse_hold(uuid, uuid) to service_role;

notify pgrst, 'reload schema';


-- Jobs -----------------------------------------------------------------------

select cron.unschedule(jobid) from cron.job where jobname = 'account-timeouts';
select cron.schedule('account-timeouts', '* * * * *', $$select public.ops_end_timeouts(200)$$);

select cron.unschedule(jobid) from cron.job where jobname = 'moderation-log-cleanup';
select cron.schedule('moderation-log-cleanup', '37 4 * * *', $$select public.moderation_log_cleanup(5000)$$);

