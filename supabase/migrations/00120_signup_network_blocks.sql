-- 00120: network blocks can refuse sign-ups
--
-- A network block (00119) gains the entry point `signups`: new accounts
-- from the network are refused. Existing accounts keep signing in, and
-- nobody is signed out; a block only ever stops an account being made.
--
-- GoTrue makes most accounts, and its before-user-created hook (00052,
-- rewritten by 00072 and 00116) is the one place every one of its paths
-- passes: signup, OAuth, magic link and OTP, invites. GoTrue v2.197.0 puts
-- the client address in the hook's `metadata.ip_address`, read from the
-- first X-Forwarded-For entry. A client can write that entry itself, so
-- production's Caddy overwrites X-Forwarded-For with the address Cloudflare
-- reported before the request reaches the gateway; behind that, the first
-- entry is the real client. The agent paths that make accounts through the
-- admin API, which skips the hook, check the same surface in the app
-- (lib/agent/agent-auth.ts, lib/agent/delegations.ts).
--
-- The network check comes last, after every check on the address, and can
-- only ever refuse: anything unexpected in it (a missing, empty or garbled
-- address, a private one GoTrue saw from inside the stack, an error, a lock
-- it cannot take at once) lets the sign-up through, because a block is a
-- tool against abuse and must never stop GoTrue making accounts. Each
-- refusal adds one hit to network_block_hits, as the web app's refusals do
-- in batches; a sign-up is rare enough to write its hit at once. Where
-- GoTrue calls the hook inside a transaction of its own that a refusal
-- rolls back (an OAuth sign-in may), the hit goes with it: the count is a
-- guide for staff, and the refusal stands either way.
--
-- The hook now writes, so it is volatile.
--
-- Service-role only, the hook GoTrue's alone. Re-runnable. Apply in
-- autocommit mode.
-- ============================================================================


-- 1. The surface ---------------------------------------------------------------

alter table public.network_blocks
  drop constraint if exists network_blocks_surfaces,
  add constraint network_blocks_surfaces check (
    cardinality(surfaces) between 1 and 6
    and surfaces <@ array['guest_endpoints', 'agent_registration', 'oauth_registration',
                          'reports', 'guest_captures', 'signups']::text[]
  );

create or replace function public.network_block_hits_add(p_hits jsonb)
returns void
language sql
security definer set search_path = ''
as $$
  insert into public.network_block_hits as h (block_id, day, surface, hits, last_hit_at)
  select b.id,
         (x.last_hit_at at time zone 'UTC')::date,
         x.surface,
         sum(x.hits),
         max(x.last_hit_at)
    from jsonb_to_recordset(coalesce(p_hits, '[]'::jsonb))
           as x(block_id uuid, surface text, hits bigint, last_hit_at timestamptz)
    join public.network_blocks b on b.id = x.block_id
   where x.hits > 0
     and x.surface in ('guest_endpoints', 'agent_registration', 'oauth_registration',
                       'reports', 'guest_captures', 'signups')
     and x.last_hit_at is not null
   group by b.id, (x.last_hit_at at time zone 'UTC')::date, x.surface
  on conflict (block_id, day, surface) do update
     set hits = h.hits + excluded.hits,
         last_hit_at = greatest(h.last_hit_at, excluded.last_hit_at);
$$;

revoke all on function public.network_block_hits_add(jsonb) from public, anon, authenticated;
grant execute on function public.network_block_hits_add(jsonb) to service_role;


-- 2. The hook ------------------------------------------------------------------
--
-- 00116's hook, every check kept exactly as it was, with the network check
-- after them.

create or replace function public.hook_before_user_created(event jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  email_domain text;
  v_refusal    text;
  v_address    text;
  v_ip         inet;
  v_block      uuid;
  v_lock       text;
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

  -- Network blocks (00119) naming `signups`. Its own block, so whatever
  -- goes wrong in it is undone and the sign-up goes ahead.
  begin
    v_address := btrim(coalesce(event #>> '{metadata,ip_address}', ''));
    if v_address <> '' then
      begin
        v_ip := v_address::inet;
      exception when others then
        v_ip := null;
      end;
      if v_ip is not null then
        -- The address alone, whatever mask it was written with.
        v_ip := host(v_ip)::inet;
        -- An IPv4-mapped IPv6 address is its IPv4 address, as the web app
        -- and the receiver read it.
        if family(v_ip) = 6 and v_ip << '::ffff:0.0.0.0/96'::inet then
          v_ip := '0.0.0.0'::inet + (v_ip - '::ffff:0.0.0.0'::inet);
        end if;
        -- An address from inside a network (GoTrue reached without a proxy
        -- in front, a container's address) names no client.
        if v_ip <<= any (array[
             '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
             '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16',
             '::/128', '::1/128', 'fc00::/7', 'fe80::/10'
           ]::inet[]) then
          v_ip := null;
        end if;
      end if;
      if v_ip is not null then
        -- Never waits on a lock, for the read or the count: one that cannot
        -- be had at once (a migration altering the table) fails into the
        -- handler below, which lets the sign-up through, rather than holding
        -- it until GoTrue's statement timeout cancels it. Restored before
        -- leaving; a failure undoes it with the rest of the block.
        v_lock := current_setting('lock_timeout');
        perform set_config('lock_timeout', '200ms', true);
        select b.id into v_block
          from public.network_blocks b
         where b.ended_at is null
           and (b.expires_at is null or b.expires_at > now())
           and 'signups' = any (b.surfaces)
           and b.network >>= v_ip
         order by masklen(b.network) desc
         limit 1;
        if v_block is not null then
          -- A sign-up is refused whether or not its hit could be counted.
          begin
            insert into public.network_block_hits as h (block_id, day, surface, hits, last_hit_at)
            values (v_block, (now() at time zone 'UTC')::date, 'signups', 1, now())
            on conflict (block_id, day, surface) do update
               set hits = h.hits + 1,
                   last_hit_at = greatest(h.last_hit_at, excluded.last_hit_at);
          exception when others then
            null;
          end;
          perform set_config('lock_timeout', v_lock, true);
          return jsonb_build_object(
            'error', jsonb_build_object(
              'http_code', 403,
              'message', 'New accounts cannot be created from this network. If you think this is a mistake, write to support@webhooks.cc.'
            )
          );
        end if;
        perform set_config('lock_timeout', v_lock, true);
      end if;
    end if;
  exception when others then
    null;
  end;
  return '{}'::jsonb;
end;
$$;

comment on function public.hook_before_user_created(jsonb) is
  'GoTrue before-user-created hook: refuses accounts at the capture domain (00052), at customers'' inbound domains (00072), banned addresses and blocked domains (00116), and from networks blocked for sign-ups (00120).';

revoke execute on function public.hook_before_user_created(jsonb) from public, anon, authenticated;
grant execute on function public.hook_before_user_created(jsonb) to supabase_auth_admin;

notify pgrst, 'reload schema';
