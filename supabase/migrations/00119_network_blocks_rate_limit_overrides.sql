-- 00119: network blocks and per-account rate-limit overrides
--
-- network_blocks: staff block an IP address or a range (IPv4 or IPv6, as a
-- cidr) from the unauthenticated entry points abusers script, from
-- /ops/blocks. Each block names the entry points it refuses (`surfaces`),
-- why, and optionally when it ends. The web app and the receiver read the
-- live blocks with a short per-process cache (lib/network-blocks/index.ts,
-- apps/receiver-rs/src/handlers/network_blocks.rs), so a check never costs
-- a query of its own; a block past `expires_at` stops applying at once,
-- because both compare the end themselves. A block lifted by hand keeps its
-- row with `ended_at`, who and why, so the page can show what ended.
--
-- One live block per network: adding a network that already has an expired
-- block closes that one first (ops_network_block_add()); adding one that is
-- still live is refused, and staff change its end instead.
--
-- network_block_hits: how often each block refused something, per day and
-- entry point. Processes count in memory and add their counts every few
-- seconds (network_block_hits_add()), so a flood is one write per process
-- per flush, never a row per request.
--
-- rate_limit_overrides: staff raise or lower the limits keyed per account
-- for one account, per limit family, by a multiplier, optionally until a
-- date (from the account page in /ops). The web app reads the live
-- overrides with a short cache and scales a family's limits by them; limits
-- keyed by address are never changed.
--
-- A daily job deletes hit counts older than 90 days, blocks that ended more
-- than a year ago (the audit log keeps every change), and overrides that
-- ended more than 30 days ago.
--
-- Service-role only. Re-runnable. Apply in autocommit mode.
-- ============================================================================


-- 1. Network blocks ------------------------------------------------------------

create table if not exists public.network_blocks (
  id          uuid primary key default gen_random_uuid(),
  network     cidr not null,
  -- The entry points it refuses; the web app's NETWORK_BLOCK_SURFACES.
  surfaces    text[] not null,
  reason      text not null,
  -- No foreign keys to staff: a staff account deleted later keeps the record.
  created_by  uuid not null,
  created_at  timestamptz not null default now(),
  -- Null: until lifted.
  expires_at  timestamptz,
  -- Lifted by hand, or closed when the same network was blocked again after
  -- it expired (ended_by null).
  ended_at    timestamptz,
  ended_by    uuid,
  end_reason  text,
  constraint network_blocks_surfaces check (
    cardinality(surfaces) between 1 and 5
    and surfaces <@ array['guest_endpoints', 'agent_registration', 'oauth_registration',
                          'reports', 'guest_captures']::text[]
  ),
  constraint network_blocks_reason check (char_length(reason) between 3 and 300),
  constraint network_blocks_end_reason check (char_length(end_reason) <= 300),
  -- Wider than an IPv4 /8 or an IPv6 /16 is a mistake, not a block.
  constraint network_blocks_width check (
    masklen(network) >= case family(network) when 4 then 8 else 16 end
  )
);

-- The live blocks, read by every process, and one live block per network.
create unique index if not exists network_blocks_live_network
  on public.network_blocks (network)
  where ended_at is null;
-- Ended blocks, newest first, for the page and the cleanup.
create index if not exists network_blocks_ended
  on public.network_blocks (ended_at desc)
  where ended_at is not null;

alter table public.network_blocks enable row level security;
revoke all on table public.network_blocks from public, anon, authenticated;
grant select, insert, update, delete on table public.network_blocks to service_role;


create table if not exists public.network_block_hits (
  block_id    uuid not null references public.network_blocks(id) on delete cascade,
  day         date not null,
  surface     text not null,
  hits        bigint not null default 0 check (hits >= 0),
  last_hit_at timestamptz not null,
  primary key (block_id, day, surface)
);

-- The cleanup deletes by day.
create index if not exists network_block_hits_day on public.network_block_hits (day);

alter table public.network_block_hits enable row level security;
revoke all on table public.network_block_hits from public, anon, authenticated;
grant select, delete on table public.network_block_hits to service_role;


-- 2. Adding a block --------------------------------------------------------------
--
-- Closes an expired block on the same network (it no longer applies, but
-- holds the live index), then inserts. A block that is still live raises
-- unique_violation, which the route answers as "already blocked".

create or replace function public.ops_network_block_add(
  p_network    cidr,
  p_surfaces   text[],
  p_reason     text,
  p_expires_at timestamptz,
  p_staff      uuid
)
returns public.network_blocks
language plpgsql
security definer set search_path = ''
as $$
declare
  v_row public.network_blocks;
begin
  if p_expires_at is not null and p_expires_at <= now() then
    raise exception 'the end is in the past' using errcode = '22023';
  end if;
  -- Two adds of one network at once: the second waits and then sees the first.
  perform pg_advisory_xact_lock(hashtextextended('network_block:' || p_network::text, 0));
  update public.network_blocks b
     set ended_at = b.expires_at
   where b.network = p_network
     and b.ended_at is null
     and b.expires_at is not null
     and b.expires_at <= now();
  insert into public.network_blocks (network, surfaces, reason, created_by, expires_at)
  values (p_network, p_surfaces, p_reason, p_staff, p_expires_at)
  returning * into v_row;
  return v_row;
end;
$$;

revoke all on function public.ops_network_block_add(cidr, text[], text, timestamptz, uuid)
  from public, anon, authenticated;
grant execute on function public.ops_network_block_add(cidr, text[], text, timestamptz, uuid)
  to service_role;


-- 3. Counting refusals -------------------------------------------------------------
--
-- p_hits: [{ "block_id": uuid, "surface": text, "hits": n, "last_hit_at": ts }].
-- Counted on the day of last_hit_at (UTC). A block deleted meanwhile is
-- skipped, never an error, so a flush cannot fail on one stale id.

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
                       'reports', 'guest_captures')
     and x.last_hit_at is not null
   group by b.id, (x.last_hit_at at time zone 'UTC')::date, x.surface
  on conflict (block_id, day, surface) do update
     set hits = h.hits + excluded.hits,
         last_hit_at = greatest(h.last_hit_at, excluded.last_hit_at);
$$;

revoke all on function public.network_block_hits_add(jsonb) from public, anon, authenticated;
grant execute on function public.network_block_hits_add(jsonb) to service_role;


-- 4. Per-account rate-limit overrides ----------------------------------------------

create table if not exists public.rate_limit_overrides (
  user_id     uuid not null references public.users(id) on delete cascade,
  -- The web app's RATE_LIMIT_FAMILIES.
  family      text not null,
  -- Each limit of the family is multiplied by this (and is at least 1).
  multiplier  numeric(6, 2) not null,
  reason      text not null,
  -- Null: until cleared.
  expires_at  timestamptz,
  set_by      uuid not null,
  set_at      timestamptz not null default now(),
  primary key (user_id, family),
  constraint rate_limit_overrides_family check (
    family in ('endpoints', 'search', 'sharing', 'teams', 'domains', 'ai', 'mcp', 'support')
  ),
  constraint rate_limit_overrides_multiplier check (multiplier between 0.1 and 50 and multiplier <> 1),
  constraint rate_limit_overrides_reason check (char_length(reason) between 3 and 300)
);

-- The cleanup.
create index if not exists rate_limit_overrides_expires
  on public.rate_limit_overrides (expires_at)
  where expires_at is not null;

alter table public.rate_limit_overrides enable row level security;
revoke all on table public.rate_limit_overrides from public, anon, authenticated;
grant select, insert, update, delete on table public.rate_limit_overrides to service_role;


-- 5. Cleanup ------------------------------------------------------------------------

select cron.unschedule(jobid) from cron.job where jobname = 'network-blocks-cleanup';
select cron.schedule(
  'network-blocks-cleanup',
  '23 4 * * *',
  $$delete from public.network_block_hits where day < (now() at time zone 'UTC')::date - 90;
    delete from public.network_blocks
     where coalesce(ended_at, expires_at) < now() - interval '365 days';
    delete from public.rate_limit_overrides
     where expires_at < now() - interval '30 days';$$
);

notify pgrst, 'reload schema';
