-- ============================================================================
-- 00123: shares, emails and client versions in the daily analytics report
-- ============================================================================
-- The daily report (apps/web/lib/analytics-reporter.ts) said nothing about
-- `whk share` previews and `whk tunnel --live` sessions, nor which version of
-- the CLI, the SDKs or the MCP server an account reads through.
--
-- analytics_api_reads.client_version: the version the client's User-Agent
-- named, the last one counted that day. Nullable: older clients send none.
--
-- analytics_add_api_reads(rows): also takes client_version; a row without one
-- keeps the version already stored. The release before this one sends no
-- versions, so either order of migration and deploy works.
--
-- analytics_daily_accounts(day): also returns
--   emails_captured   of `captured`, the emails (endpoint_daily_stats.emails)
--   api_read_versions client name to version, where one is known
--   shares_started    previews started that day, a run's reconnects once
--   live_started      live sessions started that day, the same way
--   share_requests    requests the previews started that day served, their
--                     reconnects after midnight included
--   share_bytes       bytes they served, both ways
--   cli_logins_count  the account's live `whk auth login` keys
-- and lists accounts whose only activity that day was a tunnel. A run is
-- counted on the day it started, with what it served by the time the report
-- runs (ten minutes after the day ends), so a run still open then is counted
-- short. Dropped and created again because its result type changes; the
-- reporter of the running release ignores the new columns, so this applies
-- before the deploy.
--
-- All service-role only.
-- ============================================================================

begin;

alter table public.analytics_api_reads
  add column if not exists client_version text;

alter table public.analytics_api_reads
  drop constraint if exists analytics_api_reads_client_version;
alter table public.analytics_api_reads
  add constraint analytics_api_reads_client_version
  check (client_version is null or char_length(client_version) between 1 and 32);

create or replace function public.analytics_add_api_reads(p_rows jsonb)
returns void
language sql
set search_path = ''
as $$
  insert into public.analytics_api_reads as t (user_id, day, client, reads, client_version)
  select r.user_id, r.day, left(r.client, 32), sum(r.reads),
         (array_agg(nullif(left(r.client_version, 32), ''))
            filter (where nullif(r.client_version, '') is not null))[1]
    from jsonb_to_recordset(p_rows)
         as r(user_id uuid, day date, client text, reads bigint, client_version text)
   where r.reads > 0
     and r.client <> ''
     and exists (select 1 from public.users u where u.id = r.user_id)
   group by r.user_id, r.day, left(r.client, 32)
  on conflict (user_id, day, client) do update
    set reads = t.reads + excluded.reads,
        client_version = coalesce(excluded.client_version, t.client_version);
$$;

revoke all on function public.analytics_add_api_reads(jsonb) from public, anon, authenticated;
grant execute on function public.analytics_add_api_reads(jsonb) to service_role;

-- The report's runs of one day. The table is small and written once per
-- run, so a plain index inside the transaction is fine.
create index if not exists tunnel_shares_started on public.tunnel_shares (started_at);

drop function if exists public.analytics_daily_accounts(date);

create function public.analytics_daily_accounts(p_day date)
returns table (
  user_id uuid,
  plan text,
  billing_interval text,
  subscription_status text,
  home_site text,
  signed_up_at timestamptz,
  request_limit integer,
  requests_used integer,
  overage_active boolean,
  captured bigint,
  emails_captured bigint,
  quota_rejected bigint,
  bytes bigint,
  endpoints_with_traffic bigint,
  first_capture boolean,
  audited_actions bigint,
  api_reads bigint,
  api_reads_by_client jsonb,
  api_read_versions jsonb,
  shares_started bigint,
  live_started bigint,
  share_requests bigint,
  share_bytes bigint,
  endpoints_count bigint,
  email_endpoints_count bigint,
  layout_endpoints_count bigint,
  destinations_count bigint,
  verified_domains_count bigint,
  api_keys_count bigint,
  connected_agents_count bigint,
  teams_count bigint,
  cli_logins_count bigint
)
language sql
stable
set search_path = ''
as $$
  with day_bounds as (
    -- endpoint_daily_stats.day is a UTC day, whatever the session's time zone.
    select p_day::timestamp at time zone 'UTC' as day_start,
           (p_day + 1)::timestamp at time zone 'UTC' as day_end
  ),
  traffic as (
    select s.user_id,
           sum(s.captured)::bigint as captured,
           sum(s.emails)::bigint as emails_captured,
           sum(s.quota_rejected)::bigint as quota_rejected,
           sum(s.bytes)::bigint as bytes,
           count(*) filter (where s.captured > 0)::bigint as endpoints_with_traffic
      from public.endpoint_daily_stats s
     where s.day = p_day and s.user_id is not null
     group by s.user_id
  ),
  actions as (
    select a.actor_user_id as user_id, count(*)::bigint as audited_actions
      from public.audit_events a, day_bounds b
     where a.occurred_at >= b.day_start and a.occurred_at < b.day_end
       and a.actor_user_id is not null
     group by a.actor_user_id
  ),
  reads as (
    select r.user_id,
           sum(r.reads)::bigint as api_reads,
           jsonb_object_agg(r.client, r.reads) as api_reads_by_client,
           coalesce(
             jsonb_object_agg(r.client, r.client_version)
               filter (where r.client_version is not null),
             '{}'::jsonb
           ) as api_read_versions
      from public.analytics_api_reads r
     where r.day = p_day
     group by r.user_id
  ),
  -- Every reconnect of a run is a row of its own with the same instance, so
  -- a run is the instance (a row without one is a run of its own), and it
  -- started that day when its first row did: a run that reconnects after
  -- midnight is not started again the next day.
  day_runs as (
    select s.user_id, s.kind, s.instance, s.id
      from public.tunnel_shares s, day_bounds b
     where s.started_at >= b.day_start and s.started_at < b.day_end
       and s.user_id is not null
       and s.instance is null
    union all
    select distinct on (s.user_id, s.instance) s.user_id, s.kind, s.instance, null::uuid
      from public.tunnel_shares s, day_bounds b
     where s.started_at >= b.day_start and s.started_at < b.day_end
       and s.user_id is not null
       and s.instance is not null
       and not exists (
         select 1 from public.tunnel_shares p
          where p.user_id = s.user_id and p.instance = s.instance
            and p.started_at < b.day_start
       )
  ),
  -- What each run served, its later reconnects' rows included.
  run_totals as (
    select r.user_id, r.kind,
           coalesce(sum(s.requests), 0)::bigint as requests,
           coalesce(sum(s.bytes), 0)::bigint as bytes
      from day_runs r
      join public.tunnel_shares s
        on s.user_id = r.user_id
       and (case when r.instance is null then s.id = r.id
                 else s.instance = r.instance end)
     group by r.user_id, r.kind, r.instance, r.id
  ),
  tunnels as (
    select t.user_id,
           count(*) filter (where t.kind = 'share')::bigint as shares_started,
           count(*) filter (where t.kind = 'live')::bigint as live_started,
           coalesce(sum(t.requests) filter (where t.kind = 'share'), 0)::bigint as share_requests,
           coalesce(sum(t.bytes) filter (where t.kind = 'share'), 0)::bigint as share_bytes
      from run_totals t
     group by t.user_id
  ),
  active as (
    select t.user_id from traffic t
    union
    select a.user_id from actions a
    union
    select r.user_id from reads r
    union
    select tu.user_id from tunnels tu
    union
    select u.id from public.users u, day_bounds b
     where u.created_at >= b.day_start and u.created_at < b.day_end
  )
  select u.id,
         u.plan,
         u.billing_interval,
         u.subscription_status,
         u.home_site,
         u.created_at,
         u.request_limit,
         u.requests_used,
         u.overage_active,
         coalesce(t.captured, 0),
         coalesce(t.emails_captured, 0),
         coalesce(t.quota_rejected, 0),
         coalesce(t.bytes, 0),
         coalesce(t.endpoints_with_traffic, 0),
         coalesce(t.captured, 0) > 0 and not exists (
           select 1 from public.endpoint_daily_stats p
            where p.user_id = u.id and p.day < p_day and p.captured > 0
         ),
         coalesce(a.audited_actions, 0),
         coalesce(r.api_reads, 0),
         coalesce(r.api_reads_by_client, '{}'::jsonb),
         coalesce(r.api_read_versions, '{}'::jsonb),
         coalesce(tu.shares_started, 0),
         coalesce(tu.live_started, 0),
         coalesce(tu.share_requests, 0),
         coalesce(tu.share_bytes, 0),
         (select count(*) from public.endpoints e where e.user_id = u.id),
         (select count(*) from public.endpoints e
           where e.user_id = u.id and e.last_email_at is not null),
         (select count(*) from public.endpoints e
           where e.user_id = u.id and e.layouts <> '[]'::jsonb),
         (select count(*) from public.endpoint_destinations d
            join public.endpoints e on e.id = d.endpoint_id
           where e.user_id = u.id),
         (select count(*) from public.inbound_domains i
           where i.user_id = u.id and i.status = 'verified'),
         (select count(*) from public.api_keys k
           where k.user_id = u.id and not k.is_agent_issued and not k.is_device_auth),
         (select count(*) from public.agent_registrations r
           where r.user_id = u.id and r.claimed_at is not null and r.revoked_at is null),
         (select count(*) from public.team_members m where m.user_id = u.id),
         (select count(*) from public.api_keys k
           where k.user_id = u.id and k.is_device_auth
             and (k.expires_at is null or k.expires_at > now()))
    from active
    join public.users u on u.id = active.user_id
    left join traffic t on t.user_id = u.id
    left join actions a on a.user_id = u.id
    left join reads r on r.user_id = u.id
    left join tunnels tu on tu.user_id = u.id
   order by u.id;
$$;

revoke all on function public.analytics_daily_accounts(date) from public, anon, authenticated;
grant execute on function public.analytics_daily_accounts(date) to service_role;

commit;

notify pgrst, 'reload schema';
