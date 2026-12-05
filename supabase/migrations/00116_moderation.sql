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
-- reason is left as it is (unchanged). Turning on undoes only its own reason.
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

-- 00114's suspension, now also ending a timeout and a ban when it is
-- lifted, by whatever path: a lifted suspension never leaves an end or a
-- ban hash behind. Answers as before, plus the previous end.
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
  else
    update public.users set suspended_at = null, suspended_until = null
     where id = p_user_id and suspended_at is not null;
    if not found then
      return jsonb_build_object('status', 'unchanged');
    end if;
    delete from public.account_suspensions where user_id = p_user_id;
    delete from public.banned_emails where user_id = p_user_id;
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

-- 00114's action on an open report, now recording on the account what a
-- suspension is for (the report's kind) in the same transaction.
create or replace function public.ops_act_on_report(p_report_id uuid, p_action text)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report public.abuse_reports%rowtype;
  v_result jsonb := jsonb_build_object('status', 'ok');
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
    insert into public.account_suspensions (user_id, category, report_id)
    values (v_report.user_id, left(v_report.kind, 32), v_report.id)
    on conflict (user_id) do update
      set category = excluded.category, report_id = excluded.report_id;
  elsif v_report.endpoint_id is null then
    return jsonb_build_object('status', 'no_endpoint');
  elsif p_action = 'turn_off' then
    if not public.ops_set_endpoint_disabled(v_report.endpoint_id, true, 'abuse') then
      return jsonb_build_object('status', 'unchanged');
    end if;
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

revoke all on function public.ops_act_on_report(uuid, text) from public, anon, authenticated;
grant execute on function public.ops_act_on_report(uuid, text) to service_role;

-- Staff moderate an account from the operations center, in one transaction
-- with its log row.
--   'suspend'  until lifted; on a timed-out account, makes it indefinite.
--   'timeout'  until p_until; on a suspended or timed-out account, moves the
--              end (or sets one).
--   'ban'      until lifted, and the address's hash goes on the ban list.
--   'lift'     ends the suspension (and a ban with it). A lift from a
--              report (p_report_id) lifts only a suspension a report made:
--              it is refused under the account's lock while a ban stands
--              ('banned', so a ban made after the report's page was loaded
--              stands) or when staff made or last changed the suspension on
--              the account's page ('not_from_report').
-- A banned account is only lifted: suspending or timing it out would
-- quietly keep its hash, so it is refused ('banned'). Every action but a
-- lift records its category and report (none from the account's page) in
-- account_suspensions.
-- Answers {status: 'ok' | 'unchanged' | 'not_found' | 'staff' | 'banned'
-- | 'not_suspended' | 'not_from_report' | 'invalid_until', endpoints, suspended (whether this
-- call started the suspension), was_until, until, logged (the log row's
-- action), log_id}.
create or replace function public.ops_moderate_account(
  p_user_id   uuid,
  p_action    text,
  p_until     timestamptz,
  p_category  text,
  p_reason    text,
  p_staff_id  uuid,
  p_report_id uuid default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user     record;
  v_banned   boolean;
  v_result   jsonb;
  v_until    timestamptz;
  v_started  boolean := false;
  v_endpoints integer := 0;
  v_logged   text := p_action;
  v_email    text;
  v_log      bigint;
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
  v_banned := exists (select 1 from public.banned_emails b where b.user_id = p_user_id);

  if p_action = 'lift' and p_report_id is not null then
    if v_banned then
      return jsonb_build_object('status', 'banned');
    end if;
    if exists (select 1 from public.account_suspensions a
                where a.user_id = p_user_id and a.report_id is null) then
      return jsonb_build_object('status', 'not_from_report');
    end if;
  end if;

  if p_action = 'lift' then
    if v_user.suspended_at is null then
      -- A ban without a suspension (a lift that failed half way, a row
      -- written by hand): its hash goes all the same.
      delete from public.banned_emails where user_id = p_user_id;
      if not found then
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
      'was_until', v_user.suspended_until, 'until', null, 'logged', v_logged, 'log_id', v_log);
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
  insert into public.account_suspensions (user_id, category, report_id)
  values (p_user_id, left(p_category, 32), p_report_id)
  on conflict (user_id) do update
    set category = excluded.category, report_id = excluded.report_id;

  if p_action = 'ban' then
    select au.email into v_email from auth.users au where au.id = p_user_id;
    v_email := coalesce(v_email, (select u.email from public.users u where u.id = p_user_id));
    if v_email is not null and btrim(v_email) <> '' then
      insert into public.banned_emails (email_hash, user_id, category, reason, staff_id)
      values (public.moderation_email_hash(v_email), p_user_id, p_category, p_reason, p_staff_id)
      on conflict (email_hash, user_id) do update
        set category = excluded.category,
            reason = excluded.reason, staff_id = excluded.staff_id, created_at = now();
    end if;
  end if;

  insert into public.moderation_actions (user_id, action, category, reason, until, report_id, staff_id)
  values (p_user_id, case when v_started then p_action else v_logged end,
          p_category, p_reason, v_until, p_report_id, p_staff_id)
  returning id into v_log;
  return jsonb_build_object(
    'status', 'ok', 'endpoints', v_endpoints, 'suspended', v_started,
    'was_until', v_user.suspended_until, 'until', v_until,
    'logged', case when v_started then p_action else v_logged end, 'log_id', v_log);
end;
$$;

revoke all on function public.ops_moderate_account(uuid, text, timestamptz, text, text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.ops_moderate_account(uuid, text, timestamptz, text, text, uuid, uuid) to service_role;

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
  v_user record;
begin
  for v_user in
    select u.id, u.suspended_until,
           (select a.category from public.account_suspensions a where a.user_id = u.id) as category
      from public.users u
     where u.suspended_until <= now()
     order by u.suspended_until
     limit greatest(1, least(coalesce(p_limit, 200), 1000))
     for no key update skip locked
  loop
    perform public.ops_set_account_suspended(v_user.id, false);
    -- The category of the timeout that ended, which decides whether the
    -- owner is told.
    insert into public.moderation_actions (user_id, action, category, until, owner_emailed)
    values (v_user.id, 'timeout_ended', v_user.category, v_user.suspended_until, null);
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

-- Where the app's suspensions and GoTrue's bans disagree:
--   'banned_not_suspended': GoTrue bans the account but users.suspended_at
--     is not set, so the operations center showed it as active.
--   'suspended_not_banned': suspended here but GoTrue lets it sign in (a
--     timeout whose end is less than two minutes away is left alone, since
--     GoTrue's ban may end a moment before the job lifts the suspension).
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
  order by 1
  limit 500
$$;

revoke all on function public.ops_moderation_mismatches(uuid) from public, anon, authenticated;
grant execute on function public.ops_moderation_mismatches(uuid) to service_role;

-- What the Moderation page shows beside each listed account and endpoint,
-- looked up per id so no list limit hides one:
--   accounts: the newest log row that set the suspension, the newest report
--     that acted on the account (for suspensions from before 00116, which
--     have no log row), and how many endpoints the suspension keeps off;
--   endpoints: the newest log row that turned it off for its current reason
--     (a report's takedown is logged with the report, staff's without) and,
--     for a report's takedown, the newest report that acted on it.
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
         (select m.id from public.moderation_actions m
           where m.user_id = u.id and m.endpoint_id is null
             and m.action in ('suspend', 'timeout', 'ban', 'change')
           order by m.created_at desc, m.id desc
           limit 1),
         (select r.id from public.abuse_reports r
           where r.user_id = u.id and r.target = 'endpoint' and r.acted_at is not null
           order by r.created_at desc, r.id desc
           limit 1),
         (select count(*) from public.endpoints x
           where x.user_id = u.id and x.disabled_reason = 'suspended')::integer
    from unnest(coalesce(p_user_ids, '{}')) u(id)
  union all
  select null::uuid, e.id,
         (select m.id from public.moderation_actions m
           where m.endpoint_id = e.id and m.action = 'turn_off'
             and (m.report_id is null) = (e.disabled_reason = 'staff')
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

notify pgrst, 'reload schema';


-- Jobs -----------------------------------------------------------------------

select cron.unschedule(jobid) from cron.job where jobname = 'account-timeouts';
select cron.schedule('account-timeouts', '* * * * *', $$select public.ops_end_timeouts(200)$$);

select cron.unschedule(jobid) from cron.job where jobname = 'moderation-log-cleanup';
select cron.schedule('moderation-log-cleanup', '37 4 * * *', $$select public.moderation_log_cleanup(5000)$$);

