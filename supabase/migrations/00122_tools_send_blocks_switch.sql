-- 00122: the free webhook sender answers to network blocks and a switch
--
-- The webhook sender and Zapier webhook tester under /tools send one
-- request a visitor describes from our side (POST /api/tools/send,
-- lib/tools/send-server.ts). Staff get the two levers they have for every
-- other anonymous entry point:
--
-- 1. A network-block surface, `tools_send`: a block with it refuses the
--    sender to its network. (A send to one of our capture URLs is refused
--    too when the network is blocked from `guest_captures` and the endpoint
--    has no account, which the receiver cannot apply itself, because it
--    only sees the proxy.) Live
--    blocks that refuse every entry point 00119 offered were meant to stop
--    a network's anonymous use altogether, so they gain the new surface;
--    every other block keeps exactly the surfaces staff chose.
-- 2. A switch, `tools_send`, on /ops/switches: turned off, the route answers
--    503 and both pages say the sender is paused.
--
-- The web app works before this migration: until the CHECKs below allow the
-- new names, no block row can hold `tools_send` and no switch row can be
-- named `tools_send`, so the route reads them as no block and as on (a
-- missing switch row reads as on). The ops pages do not: turning the
-- switch off fails, and so does adding any block, since a new block's
-- default surfaces include `tools_send`. Apply this before the release.
--
-- Service-role only, as before. Re-runnable. Apply in autocommit mode.
-- ============================================================================


-- 1. The network-block surface -------------------------------------------------

alter table public.network_blocks
  drop constraint if exists network_blocks_surfaces,
  add constraint network_blocks_surfaces check (
    cardinality(surfaces) between 1 and 7
    and surfaces <@ array['guest_endpoints', 'agent_registration', 'oauth_registration',
                          'reports', 'guest_captures', 'signups', 'tools_send']::text[]
  );

update public.network_blocks
   set surfaces = surfaces || array['tools_send']::text[]
 where ended_at is null
   and not ('tools_send' = any (surfaces))
   and surfaces @> array['guest_endpoints', 'agent_registration', 'oauth_registration',
                         'reports', 'guest_captures']::text[];

-- The web app counts its refusals here in batches; a surface this list
-- does not name is dropped.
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
                       'reports', 'guest_captures', 'signups', 'tools_send')
     and x.last_hit_at is not null
   group by b.id, (x.last_hit_at at time zone 'UTC')::date, x.surface
  on conflict (block_id, day, surface) do update
     set hits = h.hits + excluded.hits,
         last_hit_at = greatest(h.last_hit_at, excluded.last_hit_at);
$$;

revoke all on function public.network_block_hits_add(jsonb) from public, anon, authenticated;
grant execute on function public.network_block_hits_add(jsonb) to service_role;


-- 2. The switch ------------------------------------------------------------------

alter table public.ops_switches
  drop constraint if exists ops_switches_name,
  add constraint ops_switches_name check (name in ('ai_assists', 'tools_send'));

insert into public.ops_switches (name) values ('tools_send')
on conflict (name) do nothing;
