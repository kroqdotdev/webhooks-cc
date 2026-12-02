-- ============================================================================
-- 00114: reports about endpoints, turned-off endpoints, suspended accounts
-- ============================================================================
-- Anyone can report a capture endpoint (its URL or an address it receives
-- mail at) through /report, as previews already could, and staff act on it
-- from the operations center.
--
-- 1. Turned-off endpoints. endpoints.disabled_at and disabled_reason:
--    'abuse' when staff turned the endpoint off after a report, 'suspended'
--    when its account was suspended (undoing the suspension turns those, and
--    only those, back on). capture_webhook() reads the column from the row it
--    already loads and answers 'disabled' before anything is counted, so a
--    capture stays one call; check_email_recipient() answers 'disabled' too.
--    Turning an endpoint off settles its pending deliveries as skipped and
--    tells pending parses not to deliver, so its destinations stop at once
--    (a delivery a worker holds at that moment still finishes).
--
-- 2. Suspended accounts. users.suspended_at. ops_set_account_suspended()
--    turns the account's endpoints off (or back on) and signs it out
--    everywhere; the web app bans it in GoTrue, refuses its API keys, agent
--    tokens and sessions, and stops its live shares. Staff accounts are never
--    suspended.
--
-- 3. Reports about endpoints. abuse_reports.target ('preview' or 'endpoint'),
--    endpoint_id and slug (kept when the endpoint is deleted), a new kind
--    'stolen_data' (collecting other people's passwords or data taken by
--    malware) and a new source 'email' (a report staff record from an email).
--
-- 4. Reviews. A report opens a read-only view of the reported account
--    (support_view_sessions, now with report_id instead of a ticket) without
--    the owner's consent, as the privacy policy allows. Each look goes to
--    abuse_review_log, which only staff read: the owner's Support access list
--    (support_access_log) never shows it, so a review cannot tip off an
--    abuser. The log goes with its report.
--
-- 5. Evidence. abuse_evidence holds copies of the captured requests that show
--    the abuse, apart from normal retention, kept until a year after the
--    report's decision (or longer under a legal hold for the police or a
--    court), even if the endpoint or the account is deleted. Attachments and
--    the raw message of a stored email are not copied; the parsed email is.
--
-- Everything is service-role only. Re-runnable. Apply in autocommit mode.
-- ============================================================================


-- 1 and 2. Columns -----------------------------------------------------------
-- Nullable without defaults: adding them only changes the catalog.

alter table public.endpoints add column if not exists disabled_at timestamptz;
alter table public.endpoints add column if not exists disabled_reason text;
alter table public.users add column if not exists suspended_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'endpoints_disabled_reason') then
    alter table public.endpoints
      add constraint endpoints_disabled_reason
      check ((disabled_at is null and disabled_reason is null)
          or (disabled_at is not null and disabled_reason in ('abuse', 'suspended')))
      not valid;
  end if;
end;
$$;

alter table public.endpoints validate constraint endpoints_disabled_reason;

-- Turned-off endpoints of an account, for undoing a suspension. An earlier
-- run that failed part way can leave it invalid; it is dropped and built
-- again.
do $$
begin
  if exists (
    select 1 from pg_index i join pg_class c on c.oid = i.indexrelid
     where c.relname = 'endpoints_disabled_user' and not i.indisvalid
  ) then
    drop index public.endpoints_disabled_user;
  end if;
end;
$$;

create index concurrently if not exists endpoints_disabled_user
  on public.endpoints (user_id) where disabled_at is not null;


-- 3. Reports about endpoints -------------------------------------------------

alter table public.abuse_reports add column if not exists target text not null default 'preview';
alter table public.abuse_reports
  add column if not exists endpoint_id uuid references public.endpoints(id) on delete set null;
alter table public.abuse_reports add column if not exists slug text;
-- When staff first acted on the report (turned its endpoint off, deleted it,
-- or suspended the account). A report resolved without action keeps no
-- evidence; one that was acted on keeps it, whatever it was resolved as.
alter table public.abuse_reports add column if not exists acted_at timestamptz;
-- When staff started deleting the report's endpoint, which cannot be undone.
alter table public.abuse_reports add column if not exists endpoint_deleted_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'abuse_reports_target') then
    alter table public.abuse_reports
      add constraint abuse_reports_target
      check (target in ('preview', 'endpoint')
         and (target = 'preview' or slug is not null))
      not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'abuse_reports_slug_length') then
    alter table public.abuse_reports
      add constraint abuse_reports_slug_length
      check (slug is null or char_length(slug) <= 64)
      not valid;
  end if;
end;
$$;

alter table public.abuse_reports drop constraint if exists abuse_reports_kind_check;
alter table public.abuse_reports
  add constraint abuse_reports_kind_check
  check (kind in ('phishing', 'malware', 'csam', 'illegal', 'copyright',
                  'spam', 'privacy', 'stolen_data', 'other'))
  not valid;
alter table public.abuse_reports drop constraint if exists abuse_reports_source_check;
alter table public.abuse_reports
  add constraint abuse_reports_source_check
  check (source in ('form', 'flag', 'reputation', 'email'))
  not valid;

alter table public.abuse_reports validate constraint abuse_reports_target;
alter table public.abuse_reports validate constraint abuse_reports_slug_length;
alter table public.abuse_reports validate constraint abuse_reports_kind_check;
alter table public.abuse_reports validate constraint abuse_reports_source_check;

create index if not exists abuse_reports_endpoint
  on public.abuse_reports (endpoint_id) where endpoint_id is not null;


-- 4. Reviews -----------------------------------------------------------------

alter table public.support_view_sessions alter column ticket_id drop not null;
alter table public.support_view_sessions
  add column if not exists report_id uuid references public.abuse_reports(id) on delete cascade;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'support_view_sessions_one_reason') then
    alter table public.support_view_sessions
      add constraint support_view_sessions_one_reason
      check ((ticket_id is null) <> (report_id is null))
      not valid;
  end if;
end;
$$;

alter table public.support_view_sessions validate constraint support_view_sessions_one_reason;

create index if not exists support_view_sessions_report
  on public.support_view_sessions (report_id) where report_id is not null;

-- What staff looked at while reviewing a report. Never shown to the owner.
create table if not exists public.abuse_review_log (
  id         bigint generated always as identity primary key,
  report_id  uuid not null references public.abuse_reports(id) on delete cascade,
  -- The account whose captures were read.
  user_id    uuid references public.users(id) on delete set null,
  staff_id   uuid references public.users(id) on delete set null,
  action     text not null check (action in (
               'view_started', 'view_endpoint', 'view_request', 'view_ended',
               'evidence_kept', 'evidence_viewed', 'evidence_released')),
  target_id  text check (char_length(target_id) <= 128),
  created_at timestamptz not null default now()
);

create index if not exists abuse_review_log_report
  on public.abuse_review_log (report_id, created_at desc);
create index if not exists abuse_review_log_user
  on public.abuse_review_log (user_id) where user_id is not null;
create index if not exists abuse_review_log_staff
  on public.abuse_review_log (staff_id) where staff_id is not null;

alter table public.abuse_review_log enable row level security;
revoke all on table public.abuse_review_log from public, anon, authenticated;
grant select, insert on table public.abuse_review_log to service_role;


-- 5. Evidence ----------------------------------------------------------------

create table if not exists public.abuse_evidence (
  id            uuid primary key default gen_random_uuid(),
  -- The report outlives neither its year nor this row's: evidence keeps
  -- what it needs to stand alone, and outlives the report when it must.
  report_id     uuid references public.abuse_reports(id) on delete set null,
  report_kind   text not null,
  request_id    uuid not null,
  endpoint_id   uuid references public.endpoints(id) on delete set null,
  endpoint_slug text not null,
  user_id       uuid references public.users(id) on delete set null,
  kind          text not null,
  method        text not null,
  path          text not null,
  headers       jsonb,
  body          text,
  body_raw      bytea,
  query_raw     text,
  content_type  text,
  ip            text,
  size          integer,
  email         jsonb,
  received_at   timestamptz not null,
  kept_by       uuid references public.users(id) on delete set null,
  kept_at       timestamptz not null default now(),
  -- Set to a year after the report's decision; null while it is open.
  expires_at    timestamptz,
  -- Held for the police or a court past expires_at, until staff release it.
  legal_hold    boolean not null default false,
  unique (report_id, request_id)
);

create index if not exists abuse_evidence_report on public.abuse_evidence (report_id, received_at desc);
create index if not exists abuse_evidence_expires
  on public.abuse_evidence (expires_at) where expires_at is not null and not legal_hold;
create index if not exists abuse_evidence_endpoint
  on public.abuse_evidence (endpoint_id) where endpoint_id is not null;
create index if not exists abuse_evidence_user
  on public.abuse_evidence (user_id) where user_id is not null;
create index if not exists abuse_evidence_kept_by
  on public.abuse_evidence (kept_by) where kept_by is not null;

alter table public.abuse_evidence enable row level security;
revoke all on table public.abuse_evidence from public, anon, authenticated;
grant select, insert, update, delete on table public.abuse_evidence to service_role;


-- Functions ------------------------------------------------------------------

-- Turns an endpoint off (settling what it still had to deliver) or back on.
-- Turning on only undoes the same reason: an endpoint staff turned off after
-- a report stays off when its account's suspension ends, including one off
-- for the suspension when the report's turning off came. Turning on an
-- endpoint of a suspended account leaves it off for the suspension instead.
-- Whether it changed.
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
  if p_reason not in ('abuse', 'suspended') then
    raise exception 'invalid reason: %', p_reason using errcode = '22023';
  end if;
  if p_disabled then
    -- Off for a suspension and then turned off after a report: the report's
    -- reason wins, so lifting the suspension leaves it off.
    update public.endpoints
       set disabled_at = coalesce(disabled_at, now()), disabled_reason = p_reason
     where id = p_endpoint_id
       and (disabled_at is null or (p_reason = 'abuse' and disabled_reason = 'suspended'));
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

-- Suspends an account or ends its suspension. Suspending turns every
-- endpoint it owns off and ends its sign-in sessions; ending it turns back on
-- only the endpoints the suspension turned off. Answers the status ('ok',
-- 'unchanged', 'not_found', or 'staff', which is never suspended) and how
-- many endpoints changed.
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
    update public.users set suspended_at = null
     where id = p_user_id and suspended_at is not null;
    if not found then
      return jsonb_build_object('status', 'unchanged');
    end if;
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

-- Copies captured requests of the reported account into abuse_evidence (at
-- most 200 a call). Only requests of endpoints the report's account owns are
-- taken. How many were copied (one already kept is skipped).
create or replace function public.ops_keep_evidence(
  p_report_id   uuid,
  p_request_ids uuid[],
  p_staff_id    uuid
)
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report public.abuse_reports%rowtype;
  v_count  integer;
  v_hold   boolean;
begin
  -- No lock on the report (the evidence's foreign keys would then lock the
  -- endpoint after it, the reverse of a delete's order): a copy that lands
  -- just after a resolution is dated or deleted by abuse-evidence-cleanup.
  select * into v_report from public.abuse_reports where id = p_report_id;
  if not found or v_report.user_id is null then
    return 0;
  end if;
  if coalesce(array_length(p_request_ids, 1), 0) > 200 then
    raise exception 'at most 200 requests at a time' using errcode = '22023';
  end if;
  -- A hold on the report's evidence covers what is kept after it.
  v_hold := exists (select 1 from public.abuse_evidence
                     where report_id = v_report.id and legal_hold);
  -- A report resolved without action keeps nothing, unless a hold for the
  -- police or a court covers it.
  if v_report.status = 'resolved' and coalesce(v_report.outcome, '') like 'kept%'
     and v_report.acted_at is null and not v_hold then
    return 0;
  end if;
  insert into public.abuse_evidence (
    report_id, report_kind, request_id, endpoint_id, endpoint_slug, user_id,
    kind, method, path, headers, body, body_raw, query_raw, content_type, ip, size,
    email, received_at, kept_by, expires_at, legal_hold
  )
  select v_report.id, v_report.kind, r.id, e.id, e.slug, e.user_id,
         r.kind, r.method, r.path, r.headers, r.body, r.body_raw, r.query_raw,
         r.content_type, r.ip, r.size, r.email, r.received_at, p_staff_id,
         case when v_report.status = 'resolved'
              then coalesce(v_report.resolved_at, now()) + interval '365 days' end,
         v_hold
    from public.requests r
    join public.endpoints e on e.id = r.endpoint_id
   where r.id = any(p_request_ids)
     and e.user_id = v_report.user_id
  on conflict (report_id, request_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.ops_keep_evidence(uuid, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.ops_keep_evidence(uuid, uuid[], uuid) to service_role;

-- Copies the reported endpoint's latest captured requests (at most 200)
-- into the report's evidence without anyone reading them: for child sexual
-- abuse, where staff do not open the review, and for an endpoint with no
-- account behind it, which has no review. How many were copied.
create or replace function public.ops_keep_endpoint_evidence(
  p_report_id uuid,
  p_staff_id  uuid,
  p_limit     integer default 200
)
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report public.abuse_reports%rowtype;
  v_count  integer;
  v_hold   boolean;
begin
  select * into v_report from public.abuse_reports where id = p_report_id;
  if not found or v_report.target <> 'endpoint' or v_report.endpoint_id is null then
    return 0;
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 200 then
    raise exception 'between 1 and 200 requests at a time' using errcode = '22023';
  end if;
  v_hold := exists (select 1 from public.abuse_evidence
                     where report_id = v_report.id and legal_hold);
  -- A report resolved without action keeps nothing, unless a hold for the
  -- police or a court covers it.
  if v_report.status = 'resolved' and coalesce(v_report.outcome, '') like 'kept%'
     and v_report.acted_at is null and not v_hold then
    return 0;
  end if;
  insert into public.abuse_evidence (
    report_id, report_kind, request_id, endpoint_id, endpoint_slug, user_id,
    kind, method, path, headers, body, body_raw, query_raw, content_type, ip, size,
    email, received_at, kept_by, expires_at, legal_hold
  )
  select v_report.id, v_report.kind, r.id, e.id, e.slug, e.user_id,
         r.kind, r.method, r.path, r.headers, r.body, r.body_raw, r.query_raw,
         r.content_type, r.ip, r.size, r.email, r.received_at, p_staff_id,
         case when v_report.status = 'resolved'
              then coalesce(v_report.resolved_at, now()) + interval '365 days' end,
         v_hold
    from public.endpoints e
    cross join lateral (
      select * from public.requests q
       where q.endpoint_id = e.id
       order by q.received_at desc
       limit p_limit
    ) r
   where e.id = v_report.endpoint_id
  on conflict (report_id, request_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.ops_keep_endpoint_evidence(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.ops_keep_endpoint_evidence(uuid, uuid, integer) to service_role;

-- Staff act on an open report of an endpoint, in one transaction with
-- recording that they did, so a resolution made at the same moment either
-- comes first (and the action is refused) or sees the action. The endpoint
-- or account is locked before the report, the order a delete takes.
-- p_action: 'turn_off' or 'suspend' act here; 'delete' only records that
-- the endpoint's deletion starts (the app deletes it next). Answers
-- {status: 'ok' | 'not_found' | 'not_open' | 'no_endpoint' | 'no_account'
-- | 'unchanged' | 'staff', endpoints}.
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

-- Resolves a report of an endpoint under its row lock. Left up ('kept') is
-- refused while what staff did about it stands: its endpoint deleted, off
-- after a report, or its account suspended. Answers 'ok', 'not_found',
-- 'not_open' or 'action_stands'.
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
                where u.id = v_report.user_id and u.suspended_at is not null)) then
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

-- A decision starts the evidence's year. A report resolved without action
-- ("kept", and staff never acted on it) keeps no evidence: it is deleted at
-- once, except what a hold for the police or a court covers.
create or replace function public.abuse_reports_evidence_expiry()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  if coalesce(new.outcome, '') like 'kept%' and new.acted_at is null then
    delete from public.abuse_evidence where report_id = new.id and not legal_hold;
  end if;
  update public.abuse_evidence
     set expires_at = coalesce(new.resolved_at, now()) + interval '365 days'
   where report_id = new.id and expires_at is null;
  return null;
end;
$$;

revoke all on function public.abuse_reports_evidence_expiry() from public, anon, authenticated;

drop trigger if exists abuse_reports_evidence_expiry on public.abuse_reports;
create trigger abuse_reports_evidence_expiry
  after update of status on public.abuse_reports
  for each row
  when (new.status = 'resolved' and old.status is distinct from 'resolved')
  execute function public.abuse_reports_evidence_expiry();


-- 1. Captures refuse a turned-off endpoint ------------------------------------
-- capture_webhook(): 00092's body with the same signature, reading
-- disabled_at from the row it already loads and answering 'disabled'. The
-- receiver of the running release reads an unknown status as a plain 200
-- (HTTP) or a temporary failure (email) without storing anything, so this
-- applies before or after the release that answers 410.

begin;

create or replace function public.capture_webhook(
  p_slug            text,
  p_method          text,
  p_path            text,
  p_headers         jsonb,
  p_body            text,
  p_query_params    jsonb,
  p_content_type    text,
  p_ip              text,
  p_received_at     timestamptz,
  p_body_raw        bytea default null,
  p_kind            text default 'http',
  p_email           jsonb default null,
  p_dedupe_key      text default null,
  p_retry           boolean default false,
  p_size            integer default null,
  p_query_raw       text default null,
  p_request_id      uuid default null,
  p_object_prefix   text default null,
  p_response_status integer default null,
  p_response_rule   text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_endpoint    record;
  v_user        record;
  v_quota       record;
  v_period      record;
  v_retry_after bigint;
  v_size        integer;
  v_mock        jsonb;
  v_slug        text;
  v_request_id  uuid;
  v_team            record;
  v_billing_team_id uuid;
  v_day             date;
  -- The row this capture's quota lands on; returned so the receiver can cap
  -- concurrent captures per account.
  v_billing_key     text;
  v_kind            text;
  v_existing_id     uuid;
  v_destination     record;
  -- How a capture past the allowance was paid for: 'credit' (a one-time
  -- block) or 'overage'; null when it was not.
  v_extra           text;
  v_included        boolean;
  v_team_active     boolean;
  -- A live capture (00092): the endpoint's open live session, if any.
  v_live            boolean;
begin
  v_slug := p_slug;
  v_kind := coalesce(p_kind, 'http');
  if p_object_prefix is not null
     and (p_request_id is null or p_object_prefix <> 'm/' || p_request_id::text || '/') then
    raise exception 'object prefix must be m/<request id>/' using errcode = '22023';
  end if;
  if v_kind not in ('http', 'email') then
    raise exception 'invalid capture kind: %', v_kind using errcode = '22023';
  end if;
  v_day := (coalesce(p_received_at, now()) at time zone 'UTC')::date;

  -- 1. Look up endpoint by slug (now includes signing fields)
  select id, user_id, name, is_ephemeral, expires_at, mock_response, response_rules,
         request_count,
         signing_provider, signing_secret_encrypted, signing_header,
         agent_registration_id,
         live_session_id,
         live_grace_until,
         disabled_at,
         -- Read only for email, so an HTTP capture never loads the layouts.
         case when v_kind = 'email' then jsonb_array_length(layouts) > 0 else false end
           as has_layouts
    into v_endpoint
    from public.endpoints
   where slug = v_slug;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- 1b. Turned off by staff (00114): refused before anything is counted.
  if v_endpoint.disabled_at is not null then
    return jsonb_build_object('status', 'disabled');
  end if;

  -- 2. Check expiry
  if v_endpoint.expires_at is not null and v_endpoint.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;

  -- 2b. Email needs an owning account; nothing is billed or counted otherwise.
  if v_kind = 'email' and v_endpoint.user_id is null then
    return jsonb_build_object('status', 'not_allowed');
  end if;

  -- 2c. Retry protection. Every attempt with a key takes this lock, so two
  -- attempts of one message on one endpoint run one after the other; a retry
  -- then finds the copy an earlier attempt committed and bills nothing.
  if p_dedupe_key is not null then
    perform pg_advisory_xact_lock(
      hashtextextended(v_endpoint.id::text || ':' || p_dedupe_key, 0)
    );
    if coalesce(p_retry, false) then
      select id into v_existing_id
        from public.requests
       where endpoint_id = v_endpoint.id
         and dedupe_key = p_dedupe_key
       order by received_at desc
       limit 1;
      if v_existing_id is not null then
        return jsonb_build_object('status', 'duplicate', 'request_id', v_existing_id);
      end if;
    end if;
  end if;

  -- 3. Quota check (branching by endpoint type)
  if v_endpoint.is_ephemeral and v_endpoint.user_id is null then
    if v_endpoint.agent_registration_id is not null then
      -- Agent sandbox: one unit of the registration's budget, spent only
      -- while the registration is live and unclaimed. A capture the
      -- endpoint cap below then refuses has still spent its unit; the
      -- budget is small and never refunded, so that stays harmless.
      v_billing_key := 'agent:' || v_endpoint.agent_registration_id::text;
      update public.agent_registrations
         set sandbox_requests_used = sandbox_requests_used + 1
       where id = v_endpoint.agent_registration_id
         and claimed_at is null
         and revoked_at is null
         and expires_at > now()
         and sandbox_requests_used < sandbox_request_limit;

      if not found then
        perform public.bump_endpoint_daily_stats(v_endpoint.id, null, null, v_day, 0, 0, 1, 0);
        return jsonb_build_object('status', 'quota_exceeded', 'billing_key', v_billing_key);
      end if;
    else
      v_billing_key := 'endpoint:' || v_endpoint.id::text;
    end if;

    -- Ephemeral endpoint: atomic increment with 25-request cap
    select request_count into v_quota
      from public.check_and_increment_ephemeral(v_endpoint.id);

    if not found then
      perform public.bump_endpoint_daily_stats(v_endpoint.id, null, null, v_day, 0, 0, 1, 0);
      return jsonb_build_object('status', 'quota_exceeded', 'billing_key', v_billing_key);
    end if;

  elsif v_endpoint.user_id is not null then
    -- Team billing: oldest share into a team with an active subscription wins.
    select t.id, t.period_end, t.credit_requests, t.overage_active
      into v_team
      from public.team_endpoints te
      join public.teams t on t.id = te.team_id
     where te.endpoint_id = v_endpoint.id
       and t.subscription_status is not null
     order by te.shared_at asc
     limit 1;

    v_billing_key := case
      when v_team.id is not null then 'team:' || v_team.id::text
      else 'user:' || v_endpoint.user_id::text
    end;

    if v_team.id is not null then
      -- Pooled quota: atomic conditional increment on the single team row.
      -- The status condition re-checks the window between the select above
      -- and this update: a team deactivated in between must not be billed.
      update public.teams
         set requests_used = requests_used + 1
       where id = v_team.id
         and subscription_status is not null
         and requests_used < request_limit + block_requests;

      if found then
        v_billing_team_id := v_team.id;
      else
        -- No row updated: pool exhausted, or the team deactivated since the
        -- select. Only a still-active team may answer quota_exceeded; a
        -- deactivated one falls through to the owner's personal quota below.
        perform 1 from public.teams
         where id = v_team.id
           and subscription_status is not null;
        v_team_active := found;

        -- A still-active team past its pool spends a one-time block, then
        -- overage, before it answers quota_exceeded.
        if v_team_active and (v_team.credit_requests > 0 or v_team.overage_active) then
          v_extra := public.take_extra_request(null, v_team.id);
          if v_extra is not null then
            v_billing_team_id := v_team.id;
          end if;
        end if;

        if v_team_active and v_extra is null then
          v_retry_after := null;
          if v_team.period_end is not null and v_team.period_end > now() then
            v_retry_after := extract(epoch from (v_team.period_end - now()))::bigint * 1000;
          end if;

          perform public.bump_endpoint_daily_stats(
            v_endpoint.id, v_endpoint.user_id, v_team.id, v_day, 0, 0, 1, 0
          );
          return jsonb_build_object(
            'status', 'quota_exceeded',
            'retry_after', v_retry_after,
            'billing_key', v_billing_key
          );
        end if;
      end if;
    end if;

    if v_billing_team_id is null then
      -- Owned endpoint: check user quota
      select u.id, u.plan, u.request_limit, u.requests_used, u.period_end, u.credit_requests,
             u.overage_active, pe.quota_period
        into v_user
        from public.users u
        left join public.plan_entitlements pe on pe.key = u.plan
       where u.id = v_endpoint.user_id;

      if not found then
        return jsonb_build_object('status', 'not_found');
      end if;

      -- Free user with expired or unstarted period: start a new one. When
      -- concurrent captures race here, one starts the period and the others
      -- find no row to update once its lock is released; they carry on with
      -- the period it started instead of answering quota_exceeded.
      if v_user.quota_period = 'day' and (v_user.period_end is null or v_user.period_end <= now()) then
        select remaining, quota_limit, period_end_ts into v_period
          from public.start_free_period(v_endpoint.user_id);

        -- Refresh user row after period reset
        select u.id, u.plan, u.request_limit, u.requests_used, u.period_end, u.credit_requests,
               u.overage_active, pe.quota_period
          into v_user
          from public.users u
          left join public.plan_entitlements pe on pe.key = u.plan
         where u.id = v_endpoint.user_id;
      end if;

      -- Atomic quota check + decrement
      select remaining, quota_limit, period_end_ts into v_quota
        from public.check_and_decrement_quota(v_endpoint.user_id, 1);
      v_included := found;

      -- Past the allowance (plan plus recurring blocks): a one-time block,
      -- then overage, before quota_exceeded.
      if not v_included and (v_user.credit_requests > 0 or v_user.overage_active) then
        v_extra := public.take_extra_request(v_endpoint.user_id, null);
      end if;

      if not v_included and v_extra is null then
        -- Quota exceeded
        v_retry_after := null;
        if v_user.period_end is not null and v_user.period_end > now() then
          v_retry_after := extract(epoch from (v_user.period_end - now()))::bigint * 1000;
        end if;

        perform public.bump_endpoint_daily_stats(
          v_endpoint.id, v_endpoint.user_id, null, v_day, 0, 0, 1, 0
        );
        return jsonb_build_object(
          'status', 'quota_exceeded',
          'retry_after', v_retry_after,
          'billing_key', v_billing_key
        );
      end if;

      -- Emails billed to the user this period, for the usage split. The row
      -- is already locked by the decrement above; HTTP captures skip this.
      if v_kind = 'email' then
        update public.users
           set emails_used = case
                 when emails_period_start is not distinct from period_start then emails_used + 1
                 else 1
               end,
               emails_period_start = period_start
         where id = v_endpoint.user_id;
      end if;
    end if;

  end if;
  -- else: owned endpoint with null user_id but not ephemeral: allow through (no quota)

  -- 4. Insert the request (capture generated ID for post-response verification)
  v_size := case
    when p_size is not null and p_size >= 0 then p_size
    else coalesce(octet_length(p_body_raw), octet_length(p_body), 0)
  end;

  -- response_status and response_rule: what the receiver answered (00090).
  -- Out-of-range values are dropped rather than refused: a capture must never
  -- fail over what was recorded about its answer.
  insert into public.requests (
    id, endpoint_id, user_id, team_id, method, path, headers, body, body_raw,
    query_params, content_type, ip, size, received_at, kind, email, dedupe_key, query_raw,
    object_prefix, response_status, response_rule
  ) values (
    coalesce(p_request_id, gen_random_uuid()),
    v_endpoint.id, v_endpoint.user_id, v_billing_team_id, p_method, p_path, p_headers, p_body, p_body_raw,
    p_query_params, p_content_type, p_ip, v_size, p_received_at, v_kind, p_email, p_dedupe_key,
    nullif(left(p_query_raw, 8192), ''), p_object_prefix,
    case when p_response_status between 100 and 599 then p_response_status::smallint end,
    nullif(left(p_response_rule, 200), '')
  )
  returning id into v_request_id;

  -- 5. Increment endpoint request count (ephemeral already incremented above)
  -- (the count and when mail last arrived, in one update of the row)
  if not (v_endpoint.is_ephemeral and v_endpoint.user_id is null) then
    update public.endpoints
       set request_count = request_count + 1,
           last_email_at = case when v_kind = 'email' then now() else last_email_at end
     where id = v_endpoint.id;
  end if;

  -- 5b. Forwarding: queue one delivery per enabled destination that takes
  -- this kind, in the capture's own transaction, so a captured request is
  -- never lost before it is queued; the web app's worker sends them
  -- (claim_email_deliveries) and checks each destination's filter there.
  -- A destination switched off while this runs leaves at most a row the
  -- claim settles.
  -- An email to an endpoint with layouts is parsed first; the parse job is
  -- the durable queue entry, and complete_request_parse() queues the
  -- deliveries once the parsed result is stored.
  if v_kind = 'email' and v_endpoint.has_layouts then
    insert into public.request_parses (request_id, endpoint_id)
    values (v_request_id, v_endpoint.id);
  else
    for v_destination in
      select d.id
        from public.endpoint_destinations d
       where d.endpoint_id = v_endpoint.id
         and d.enabled
         and case v_kind when 'email' then d.email else d.http end
       order by d.position, d.created_at
    loop
      perform public.queue_destination_delivery(v_request_id, v_endpoint.id, v_destination.id, v_kind);
    end loop;
  end if;

  perform public.bump_endpoint_daily_stats(
    v_endpoint.id, v_endpoint.user_id, v_billing_team_id, v_day,
    1, (v_billing_team_id is not null)::integer, 0, v_size,
    (v_kind = 'email')::integer
  );

  -- 5c. Live (00092): an HTTP capture of an endpoint whose live session is
  -- still open is relayed by the receiver to the session's tunnel. One
  -- primary key read, only when the endpoint names a session.
  v_live := false;
  if v_kind = 'http' and v_endpoint.live_session_id is not null then
    select true into v_live
      from public.tunnel_shares s
     where s.id = v_endpoint.live_session_id
       and s.kind = 'live'
       and s.ended_at is null;
    v_live := coalesce(v_live, false);
  end if;
  -- A session that just dropped (00091, live_grace_until): still live for two
  -- minutes, so the sender gets the edge's 502 while the CLI reconnects
  -- instead of the mock's 200. Read from the row already loaded.
  if v_kind = 'http' and not v_live and v_endpoint.live_grace_until > now() then
    v_live := true;
  end if;

  -- 6. Build response
  v_mock := null;
  if v_endpoint.mock_response is not null
     and jsonb_typeof(v_endpoint.mock_response) = 'object'
     and (v_endpoint.mock_response ? 'status')
  then
    v_mock := v_endpoint.mock_response;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'request_id', v_request_id,
    'mock_response', v_mock,
    'response_rules', v_endpoint.response_rules,
    'retry_after', null::bigint,
    -- Notifications are destinations now (00063); the receiver sends none.
    'notification_url', null::text,
    'endpoint_name', v_endpoint.name,
    'signing_provider', v_endpoint.signing_provider,
    'signing_secret_encrypted', encode(v_endpoint.signing_secret_encrypted, 'base64'),
    'signing_header', v_endpoint.signing_header,
    'billing_key', v_billing_key,
    'endpoint_id', v_endpoint.id,
    'live', v_live
  );
end;
$$;

revoke all on function public.capture_webhook(
  text, text, text, jsonb, text, jsonb, text, text, timestamptz, bytea, text, jsonb,
  text, boolean, integer, text, uuid, text, integer, text
) from public, anon, authenticated;
grant execute on function public.capture_webhook(
  text, text, text, jsonb, text, jsonb, text, text, timestamptz, bytea, text, jsonb,
  text, boolean, integer, text, uuid, text, integer, text
) to service_role;

-- check_email_recipient(): 00067's body, answering 'disabled' for a
-- turned-off endpoint (the MX host refuses the recipient for good).
create or replace function public.check_email_recipient(p_slug text)
returns jsonb
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  v_endpoint record;
  v_team     record;
  v_user     record;
begin
  select id, user_id, expires_at, disabled_at
    into v_endpoint
    from public.endpoints
   where slug = p_slug;

  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;

  if v_endpoint.disabled_at is not null then
    return jsonb_build_object('status', 'disabled', 'endpoint_id', v_endpoint.id);
  end if;

  if v_endpoint.expires_at is not null and v_endpoint.expires_at <= now() then
    return jsonb_build_object('status', 'expired', 'endpoint_id', v_endpoint.id);
  end if;

  if v_endpoint.user_id is null then
    return jsonb_build_object('status', 'guest', 'endpoint_id', v_endpoint.id);
  end if;

  select t.id, t.requests_used, t.request_limit, t.block_requests
    into v_team
    from public.team_endpoints te
    join public.teams t on t.id = te.team_id
   where te.endpoint_id = v_endpoint.id
     and t.subscription_status is not null
   order by te.shared_at asc
   limit 1;

  if v_team.id is not null then
    if v_team.requests_used >= v_team.request_limit + v_team.block_requests
       and not public.has_extra_request(null, v_team.id) then
      return jsonb_build_object('status', 'over_quota', 'endpoint_id', v_endpoint.id);
    end if;
    return jsonb_build_object('status', 'ok', 'endpoint_id', v_endpoint.id);
  end if;

  select u.plan, u.request_limit, u.block_requests, u.requests_used, u.period_end,
         pe.quota_period
    into v_user
    from public.users u
    left join public.plan_entitlements pe on pe.key = u.plan
   where u.id = v_endpoint.user_id;

  if not found then
    return jsonb_build_object('status', 'unknown');
  end if;

  if v_user.quota_period = 'day' and (v_user.period_end is null or v_user.period_end <= now()) then
    return jsonb_build_object('status', 'ok', 'endpoint_id', v_endpoint.id);
  end if;

  if v_user.requests_used + 1 > v_user.request_limit + v_user.block_requests
     and not public.has_extra_request(v_endpoint.user_id, null) then
    return jsonb_build_object('status', 'over_quota', 'endpoint_id', v_endpoint.id);
  end if;

  return jsonb_build_object('status', 'ok', 'endpoint_id', v_endpoint.id);
end;
$$;

revoke all on function public.check_email_recipient(text) from public, anon, authenticated;
grant execute on function public.check_email_recipient(text) to service_role;

commit;


-- Jobs -----------------------------------------------------------------------

-- Evidence a year after the decision, unless it is held for the police or a
-- court.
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
       and coalesce(r.outcome, '') like 'kept%';
    update public.abuse_evidence e
       set expires_at = coalesce(r.resolved_at, now()) + interval '365 days'
      from public.abuse_reports r
     where r.id = e.report_id and e.expires_at is null and r.status = 'resolved'$$
);

-- 00091's report cleanup, now keeping a report while evidence kept for it
-- remains (a legal hold can outlast the report's year), so staff can still
-- find, read and release that evidence from the report, and while what a
-- report that was acted on led to is still in force (its endpoint off after
-- a report, its account suspended), since turning on and lifting are done
-- from it.
select cron.unschedule(jobid) from cron.job where jobname = 'tunnel-reports-cleanup';
select cron.schedule(
  'tunnel-reports-cleanup',
  '41 4 * * *',
  $$update public.abuse_reports r
       set reporter_name = null, reporter_email = null
     where (r.reporter_name is not null or r.reporter_email is not null)
       and r.status = 'resolved'
       and r.resolved_at < now() - interval '90 days';
    delete from public.abuse_reports r
     where r.status = 'resolved'
       and r.created_at < now() - interval '365 days'
       and not exists (select 1 from public.abuse_evidence e where e.report_id = r.id)
       and not (r.acted_at is not null and (
             exists (select 1 from public.endpoints e
                      where e.id = r.endpoint_id and e.disabled_reason = 'abuse')
          or exists (select 1 from public.users u
                      where u.id = r.user_id and u.suspended_at is not null)))$$
);
