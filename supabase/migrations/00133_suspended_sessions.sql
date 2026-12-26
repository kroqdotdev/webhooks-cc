-- ============================================================================
-- 00133: client reads, Realtime joins and new credentials follow the account's
--        suspension
-- ============================================================================
-- The web app refuses a session of a suspended account (lib/api-auth.ts), and
-- of one without a users row, which cannot be told from a suspended one. The
-- policies a browser token meets in PostgREST and Realtime now hold to the
-- same rule, the way session_mfa_ok() (00087) holds them to the second factor.
--
-- 1. session_account_ok(): the session's account exists and is not suspended.
--    True without a user (auth.uid() is null), so anonymous readers keep what
--    their own policies give them. An error in it fails the statement, which
--    reads nothing. In plpgsql because its plan is kept for the connection:
--    a SQL function is planned again for every statement, over three times
--    the cost.
--
-- 2. A restrictive SELECT policy for signed-in clients on every table where a
--    client role can read rows of an account: users, endpoints, requests,
--    api_keys and device_codes, and on realtime.messages, which Realtime reads
--    to decide a join. Wrapped in a select, it runs once per statement, not
--    per row. Published blog posts and the site totals are public, and every
--    other table gives client roles no rows, so they have none.
--
-- 3. can_join_realtime_topic() asks the same, for a caller that is not the
--    policy. can_view_team_endpoint() runs per row and stays as it is: every
--    policy that uses it sits beside one from step 2.
--
-- 4. An approval given before a suspension hands over nothing during it. The
--    functions that turn one into a key or a connection ask under the lock
--    they already take on the account's row, which a suspension takes too:
--    claim_device_code(), redeem_oauth_code(), complete_agent_claim() and
--    link_team_idjag_identity() (a member's connect window). A suspended
--    account answers as a missing one, a status every web release knows; the
--    window binds nothing and the usual ceremony starts instead. The claim
--    grant marks its registration collected with a plain update, so a trigger
--    leaves that row as it is. Nothing but the OAuth code, which any try uses
--    up, is lost: what has not run out by the end of the suspension works
--    again. A connection made earlier keeps refreshing (rotate_oauth_refresh()
--    and the assertion exchange are unchanged): its tokens are refused while
--    the account is suspended, and an agent told its grant is gone would drop
--    a connection that is good again after a timeout.
--
-- A Realtime channel that is already joined stays until its token expires (an
-- hour at most) or is renewed: Realtime reads the policies at the join and at
-- a new token only, and GoTrue gives a suspended account no new one. Until
-- then it carries what the topics always carry, event names and ids.
--
-- Each policy is created in a statement of its own, so only one table is
-- locked at a time, and only for the change of the catalogue: held together,
-- the locks could deadlock with a capture. The trigger is the same, on the
-- small agent_registrations. If one times out, run the file
-- again; what is there already is left alone, without a lock. Works with web
-- releases from before and after it. Apply in autocommit mode.
-- ============================================================================

-- 1. The check --------------------------------------------------------------
create or replace function public.session_account_ok()
returns boolean
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return true;
  end if;
  return exists (
    select 1 from public.users u
     where u.id = v_uid and u.suspended_at is null
  );
end;
$$;

-- Policies run with the caller's rights, so client roles need EXECUTE.
revoke all on function public.session_account_ok() from public;
grant execute on function public.session_account_ok() to anon, authenticated, service_role;


-- 2. The policies -----------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'public.users'::regclass and polname = 'users_account') then
    create policy users_account on public.users
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'public.api_keys'::regclass and polname = 'api_keys_account') then
    create policy api_keys_account on public.api_keys
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;

-- No client role reads a row here today; as with the second factor, a policy
-- added later is held to the rule from the start.
do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'public.device_codes'::regclass and polname = 'device_codes_account') then
    create policy device_codes_account on public.device_codes
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'public.endpoints'::regclass and polname = 'endpoints_account') then
    create policy endpoints_account on public.endpoints
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'public.requests'::regclass and polname = 'requests_account') then
    create policy requests_account on public.requests
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;

-- Joining a private Realtime topic reads realtime.messages.
do $$
begin
  if not exists (select 1 from pg_policy
                  where polrelid = 'realtime.messages'::regclass and polname = 'webhooks_cc_topics_account') then
    create policy webhooks_cc_topics_account on realtime.messages
      as restrictive for select to authenticated
      using ((select public.session_account_ok()));
  end if;
end;
$$;


-- 3. The Realtime check -----------------------------------------------------
-- As in 00043, with the account asked first.
create or replace function public.can_join_realtime_topic(p_topic text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_endpoint_id uuid;
begin
  if v_uid is null or p_topic is null then
    return false;
  end if;

  if public.session_account_ok() is not true then
    return false;
  end if;

  if p_topic = 'user:' || v_uid::text then
    return true;
  end if;

  if p_topic !~ '^endpoint:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_endpoint_id := substr(p_topic, length('endpoint:') + 1)::uuid;

  return exists (
    select 1
      from public.endpoints e
     where e.id = v_endpoint_id
       and e.user_id = v_uid
  ) or public.can_view_team_endpoint(v_endpoint_id);
end;
$$;

revoke all on function public.can_join_realtime_topic(text) from public;
revoke all on function public.can_join_realtime_topic(text) from anon;
grant execute on function public.can_join_realtime_topic(text) to authenticated, service_role;


-- 4. Credentials approved before the suspension -----------------------------
-- As in 00056, for an account that is not suspended.
create or replace function public.claim_device_code(
  p_device_code text,
  p_key_hash text,
  p_key_prefix text,
  p_key_name text,
  p_key_expires_at timestamptz,
  p_max_keys integer
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_code public.device_codes%rowtype;
  v_email text;
  v_key_count integer;
  v_excess integer;
  v_rotatable integer;
begin
  select * into v_code
  from public.device_codes
  where device_code = p_device_code
  for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;
  if v_code.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;
  if v_code.status <> 'authorized' or v_code.user_id is null then
    return jsonb_build_object('status', 'not_authorized');
  end if;

  -- Serialize concurrent claims per user (same pattern as accept_team_invite):
  -- the cap check below is only correct while no other claim can interleave.
  select email into v_email
  from public.users
  where id = v_code.user_id
    and suspended_at is null
  for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  select count(*) into v_key_count
  from public.api_keys
  where user_id = v_code.user_id
    and agent_registration_id is null;

  if v_key_count >= p_max_keys then
    v_excess := v_key_count - p_max_keys + 1;

    select count(*) into v_rotatable
    from public.api_keys
    where user_id = v_code.user_id
      and is_device_auth;

    -- Checked before deleting anything: a plain `return` still commits prior
    -- statements, so the key_limit path must not have rotated any keys.
    if v_rotatable < v_excess then
      return jsonb_build_object('status', 'key_limit');
    end if;

    delete from public.api_keys
    where id in (
      select id
      from public.api_keys
      where user_id = v_code.user_id
        and is_device_auth
      order by created_at asc
      limit v_excess
    );
  end if;

  delete from public.device_codes where id = v_code.id;

  insert into public.api_keys (user_id, key_hash, key_prefix, name, expires_at, is_device_auth)
  values (v_code.user_id, p_key_hash, p_key_prefix, p_key_name, p_key_expires_at, true);

  return jsonb_build_object(
    'status', 'ok',
    'user_id', v_code.user_id,
    'email', v_email
  );
end;
$$;

revoke all on function public.claim_device_code(text, text, text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.claim_device_code(text, text, text, text, timestamptz, integer)
  to service_role;

-- As in 00066, the same.
create or replace function public.redeem_oauth_code(
  p_code_hash      text,
  p_client_id      text,
  p_redirect_uri   text,
  p_code_challenge text,
  p_refresh_hash   text,
  p_expires_at     timestamptz,
  p_max_agents     integer
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_code      public.oauth_authorization_codes%rowtype;
  v_connected integer;
  v_id        uuid;
begin
  select * into v_code
    from public.oauth_authorization_codes
   where code_hash = p_code_hash
     for update;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  if v_code.used_at is not null then
    -- A second use: whoever holds the code now may not be its client.
    if v_code.registration_id is not null then
      update public.agent_registrations
         set revoked_at = now()
       where id = v_code.registration_id
         and revoked_at is null;
      delete from public.api_keys where agent_registration_id = v_code.registration_id;
    end if;
    return jsonb_build_object('status', 'replayed');
  end if;

  -- Whatever happens next, the code is spent.
  update public.oauth_authorization_codes
     set used_at = now()
   where code_hash = p_code_hash;

  if v_code.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;
  if v_code.client_id <> p_client_id
     or v_code.redirect_uri <> p_redirect_uri
     or v_code.code_challenge <> p_code_challenge then
    return jsonb_build_object('status', 'mismatch');
  end if;

  -- Serialize this user's connections so the cap below holds.
  perform 1 from public.users
   where id = v_code.user_id and suspended_at is null for update;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  select count(*)
    into v_connected
    from public.agent_registrations
   where user_id = v_code.user_id
     and claimed_at is not null
     and revoked_at is null;
  if v_connected >= p_max_agents then
    return jsonb_build_object('status', 'too_many_agents');
  end if;

  insert into public.agent_registrations (
    kind, user_id, client_name, expires_at, claimed_at,
    oauth_client_id, oauth_refresh_hash, oauth_refreshed_at
  )
  values (
    'oauth', v_code.user_id, left(v_code.client_name, 64), p_expires_at, now(),
    v_code.client_id, p_refresh_hash, now()
  )
  returning id into v_id;

  update public.oauth_authorization_codes
     set registration_id = v_id
   where code_hash = p_code_hash;

  return jsonb_build_object(
    'status', 'ok',
    'registration_id', v_id,
    'user_id', v_code.user_id,
    'scope', v_code.scope,
    'resource', v_code.resource
  );
end;
$$;

revoke all on function public.redeem_oauth_code(text, text, text, text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.redeem_oauth_code(text, text, text, text, text, timestamptz, integer)
  to service_role;

-- As in 00056, the same.
create or replace function public.complete_agent_claim(
  p_attempt_token_hash text,
  p_user_code_hash     text,
  p_user_id            uuid,
  p_user_email         text,
  p_max_agents         integer,
  p_max_failures       integer,
  p_max_adopt          integer default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_registration public.agent_registrations%rowtype;
  v_connected    integer;
  v_ever         integer;
  v_adopted      text[];
begin
  select * into v_registration
    from public.agent_registrations
   where attempt_token_hash = p_attempt_token_hash
     for update;

  if not found or v_registration.revoked_at is not null then
    return jsonb_build_object('status', 'invalid');
  end if;
  if v_registration.claimed_at is not null then
    return jsonb_build_object('status', 'already_claimed', 'registration_id', v_registration.id);
  end if;
  if v_registration.expires_at <= now()
     or v_registration.attempt_expires_at is null
     or v_registration.attempt_expires_at <= now() then
    return jsonb_build_object('status', 'expired', 'registration_id', v_registration.id);
  end if;
  if v_registration.attempt_denied_at is not null then
    return jsonb_build_object('status', 'denied', 'registration_id', v_registration.id);
  end if;
  if v_registration.attempt_failures >= p_max_failures then
    return jsonb_build_object('status', 'locked', 'registration_id', v_registration.id);
  end if;
  -- Only the human the agent named may complete it. Not a failed guess.
  if lower(coalesce(p_user_email, '')) is distinct from v_registration.attempt_login_hint then
    return jsonb_build_object('status', 'wrong_account', 'registration_id', v_registration.id);
  end if;

  if v_registration.attempt_user_code_hash is distinct from p_user_code_hash then
    update public.agent_registrations
       set attempt_failures = attempt_failures + 1
     where id = v_registration.id;
    return jsonb_build_object(
      'status', case
        when v_registration.attempt_failures + 1 >= p_max_failures then 'locked'
        else 'wrong_code'
      end,
      'registration_id', v_registration.id,
      'remaining', greatest(p_max_failures - v_registration.attempt_failures - 1, 0)
    );
  end if;

  -- Serialize this user's claims so the cap below holds.
  perform 1 from public.users
   where id = p_user_id and suspended_at is null for update;
  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  select count(*) filter (where revoked_at is null), count(*)
    into v_connected, v_ever
    from public.agent_registrations
   where user_id = p_user_id
     and claimed_at is not null;

  if v_connected >= p_max_agents then
    return jsonb_build_object('status', 'too_many_agents', 'registration_id', v_registration.id);
  end if;

  update public.agent_registrations
     set user_id = p_user_id,
         claimed_at = now(),
         attempt_token_hash = null,
         attempt_user_code_hash = null
   where id = v_registration.id;

  -- Adopt the live sandbox endpoints, oldest first, up to the cap. They keep
  -- their slugs and captures; 00053's trigger gives the requests the owner.
  with picked as (
    select id
      from public.endpoints
     where agent_registration_id = v_registration.id
       and expires_at > now()
     order by created_at
     limit p_max_adopt
  ),
  adopted as (
    update public.endpoints e
       set user_id = p_user_id,
           is_ephemeral = false,
           expires_at = null,
           agent_registration_id = null
      from picked
     where e.id = picked.id
    returning e.slug
  )
  select coalesce(array_agg(slug order by slug), '{}') into v_adopted from adopted;

  -- Whatever was not adopted goes now rather than waiting for cleanup.
  delete from public.endpoints where agent_registration_id = v_registration.id;
  -- Pre-claim tokens stop working: only the claim token holder gets
  -- account credentials, through the claim grant.
  delete from public.api_keys
   where agent_registration_id = v_registration.id
     and user_id is null;

  return jsonb_build_object(
    'status', 'ok',
    'registration_id', v_registration.id,
    'kind', v_registration.kind,
    'client_name', v_registration.client_name,
    'adopted', to_jsonb(v_adopted),
    'first_agent', v_ever = 0
  );
end;
$$;

revoke all on function public.complete_agent_claim(text, text, uuid, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function public.complete_agent_claim(text, text, uuid, text, integer, integer, integer)
  to service_role;

-- As in 00105, with the window bound only for an account that is not suspended.
create or replace function public.link_team_idjag_identity(
  p_iss                text,
  p_sub                text,
  p_email              text,
  p_client_id          text,
  p_client_name        text,
  p_claim_token_hash   text,
  p_attempt_token_hash text,
  p_user_code_hash     text,
  p_lifetime_seconds   integer,
  p_attempt_seconds    integer,
  p_max_attempts       integer,
  p_max_pending        integer,
  p_max_agents         integer
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user_id      uuid;
  v_trust_ids    uuid[];
  v_trust_id     uuid;
  v_team_id      uuid;
  v_window       public.team_idjag_connect_windows%rowtype;
  v_registration public.agent_registrations%rowtype;
  v_connected    integer;
  v_closed       jsonb;
  v_result       jsonb;
begin
  -- Exact match: emails are stored lower-cased.
  select id into v_user_id from public.users where email = p_email;
  if v_user_id is null then
    return jsonb_build_object('status', 'not_member');
  end if;

  -- The same lock as link_agent_idjag_identity(), taken first so the checks
  -- below and its decision see one state.
  perform pg_advisory_xact_lock(hashtextextended('agent-idjag:' || p_iss || '#' || p_sub, 0));

  -- The person's row next, before any membership: deleting the account
  -- locks it first and then its memberships (the cascade), so taking them
  -- the other way round could deadlock with it. Held to the end, it also
  -- serializes this person's connections, so the cap below holds as it does
  -- for a claim. An account deleted meanwhile is no member.
  perform 1 from public.users where id = v_user_id for update;
  if not found then
    return jsonb_build_object('status', 'not_member');
  end if;

  -- Hold the person's memberships of teams trusting this issuer, and those
  -- trust rows, until this transaction ends: a member leaving (or a trust
  -- row going) waits, and its trigger then sees what this call bound or left
  -- pending and revokes it, instead of running in between and missing it.
  perform 1
    from public.team_members m
    join public.team_idjag_issuers t on t.team_id = m.team_id
   where m.user_id = v_user_id
     and t.issuer = p_iss
     for share of m, t;

  -- Trust rows of teams this person belongs to, oldest first.
  select array_agg(t.id order by t.created_at, t.id) into v_trust_ids
    from public.team_idjag_issuers t
    join public.team_members m on m.team_id = t.team_id and m.user_id = v_user_id
   where t.issuer = p_iss
     and (cardinality(t.allowed_client_ids) = 0 or p_client_id = any(t.allowed_client_ids));

  if v_trust_ids is null then
    if exists (
      select 1
        from public.team_idjag_issuers t
        join public.team_members m on m.team_id = t.team_id and m.user_id = v_user_id
       where t.issuer = p_iss
    ) then
      return jsonb_build_object('status', 'client_not_allowed');
    end if;
    return jsonb_build_object('status', 'not_member');
  end if;

  select * into v_registration
    from public.agent_registrations
   where idjag_iss = p_iss
     and idjag_sub = p_sub
     and revoked_at is null
     for update;

  if found and v_registration.claimed_at is not null then
    -- A delegation on file links only for the member it was made for, and
    -- only while it came through a trust row that still covers them.
    if v_registration.user_id is distinct from v_user_id
       or v_registration.idjag_team_issuer_id is null
       or not (v_registration.idjag_team_issuer_id = any(v_trust_ids)) then
      return jsonb_build_object('status', 'identity_mismatch');
    end if;
    select team_id into v_team_id
      from public.team_idjag_issuers where id = v_registration.idjag_team_issuer_id;
    -- The member's agent is connected through this issuer already, so a
    -- window they opened for it has done its job: closed, so no other
    -- identity with their email can bind in what is left of it.
    with closed as (
      delete from public.team_idjag_connect_windows
       where user_id = v_user_id
         and trust_id = any(v_trust_ids)
      returning trust_id
    )
    select coalesce(jsonb_agg(
             jsonb_build_object('trust_id', c.trust_id, 'team_id', t.team_id)
             order by c.trust_id
           ), '[]')
      into v_closed
      from closed c
      join public.team_idjag_issuers t on t.id = c.trust_id;
    return jsonb_build_object(
      'status', 'linked',
      'registration_id', v_registration.id,
      'user_id', v_registration.user_id,
      'team_id', v_team_id,
      'created', false,
      'bound', false,
      'windows_closed', v_closed
    );
  end if;

  -- The member opened a window for one of these trust rows: the first
  -- assertion inside it binds, if the account's email is verified. The
  -- window is locked and deleted, so only one assertion ever uses it.
  select w.* into v_window
    from public.team_idjag_connect_windows w
    join public.team_idjag_issuers t on t.id = w.trust_id
   where w.user_id = v_user_id
     and w.trust_id = any(v_trust_ids)
     and w.expires_at > now()
   order by t.created_at, t.id
   limit 1
     for update of w;

  if found and exists (
    select 1 from auth.users where id = v_user_id and email_confirmed_at is not null
  ) and exists (
    select 1 from public.users where id = v_user_id and suspended_at is null
  ) then
    -- This user's connections are serialized by the users row lock above.
    select count(*) into v_connected
      from public.agent_registrations
     where user_id = v_user_id
       and claimed_at is not null
       and revoked_at is null;
    if v_connected >= p_max_agents then
      return jsonb_build_object('status', 'too_many_agents');
    end if;

    -- A ceremony this identity started holds nothing (no tokens, no
    -- endpoints); the bound delegation takes its place.
    if v_registration.id is not null then
      delete from public.agent_registrations where id = v_registration.id;
    end if;

    insert into public.agent_registrations (
      kind, user_id, client_name, claimed_at, expires_at,
      idjag_iss, idjag_sub, idjag_team_issuer_id, idjag_client_id
    ) values (
      -- Claimed from the start: no unclaimed lifetime.
      'identity_assertion', v_user_id, left(p_client_name, 200), now(), now(),
      p_iss, p_sub, v_window.trust_id, left(p_client_id, 512)
    )
    returning * into v_registration;

    delete from public.team_idjag_connect_windows
     where trust_id = v_window.trust_id and user_id = v_user_id;

    select team_id into v_team_id from public.team_idjag_issuers where id = v_window.trust_id;
    return jsonb_build_object(
      'status', 'linked',
      'registration_id', v_registration.id,
      'user_id', v_user_id,
      'team_id', v_team_id,
      'trust_id', v_window.trust_id,
      'created', true,
      'bound', true,
      'window_opened_at', v_window.opened_at
    );
  end if;

  -- No delegation and no window: the member confirms through the claim
  -- ceremony. Never a new account (p_jit_user_id null).
  v_result := public.link_agent_idjag_identity(
    p_iss, p_sub, p_email, null,
    p_claim_token_hash, p_attempt_token_hash, p_user_code_hash,
    p_lifetime_seconds, p_attempt_seconds, p_max_attempts, p_max_pending
  );

  if v_result->>'status' = 'pending' then
    -- Keep the trust row this ceremony started through; a re-issued
    -- ceremony keeps the one it has while that still covers the member.
    select idjag_team_issuer_id into v_trust_id
      from public.agent_registrations
     where id = (v_result->>'registration_id')::uuid;
    if v_trust_id is null or not (v_trust_id = any(v_trust_ids)) then
      v_trust_id := v_trust_ids[1];
      update public.agent_registrations
         set idjag_team_issuer_id = v_trust_id
       where id = (v_result->>'registration_id')::uuid;
    end if;
    -- The agent's name, for the claim page.
    update public.agent_registrations
       set client_name = coalesce(client_name, left(p_client_name, 200)),
           idjag_client_id = left(p_client_id, 512)
     where id = (v_result->>'registration_id')::uuid;
    select team_id into v_team_id from public.team_idjag_issuers where id = v_trust_id;
    v_result := v_result || jsonb_build_object('team_id', v_team_id);
  end if;

  return v_result;
end;
$$;

revoke all on function public.link_team_idjag_identity(
  text, text, text, text, text, text, text, text, integer, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.link_team_idjag_identity(
  text, text, text, text, text, text, text, text, integer, integer, integer, integer, integer
) to service_role;

-- The claim grant's collection (lib/agent/claims.ts) is an update that sets
-- claim_consumed_at. For a suspended account the row is left as it is, so the
-- update finds nothing and no token is made.
create or replace function public.agent_claim_collection_allowed()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  -- A suspension under way holds the row, so this waits for it.
  perform 1 from public.users
   where id = new.user_id and suspended_at is null for share;
  if not found then
    return null;
  end if;
  return new;
end;
$$;

revoke all on function public.agent_claim_collection_allowed()
  from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_trigger
                  where tgrelid = 'public.agent_registrations'::regclass
                    and tgname = 'agent_registrations_collection_allowed') then
    create trigger agent_registrations_collection_allowed
      before update of claim_consumed_at on public.agent_registrations
      for each row
      when (old.claim_consumed_at is null
            and new.claim_consumed_at is not null
            and new.user_id is not null)
      execute function public.agent_claim_collection_allowed();
  end if;
end;
$$;

notify pgrst, 'reload schema';
