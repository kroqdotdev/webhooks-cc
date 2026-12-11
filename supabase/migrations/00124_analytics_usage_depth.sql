-- ============================================================================
-- 00124: tool calls, refusals, forwarding and parsing, guests and package
-- downloads in the daily analytics report
-- ============================================================================
-- What the daily report (apps/web/lib/analytics-reporter.ts) could not see:
--
-- analytics_counts: daily counts the web app keeps in memory and adds about
--   once a minute per process (lib/analytics-counts.ts), one row per account,
--   day, metric, client and key: MCP tool calls (`mcp_tool`, the tool), an
--   API key turned away by a route that needs a session (`refused`), an
--   account's own rate limits (`rate_limited`, the family), and guest
--   endpoints (`guest`), which have no account and are counted under the nil
--   id. No foreign key, since the site's rows have no account; the report
--   reads only accounts that exist. Kept 35 days.
--
-- endpoint_daily_work: deliveries and parses finished per endpoint and UTC
--   day. A delivered request is often deleted minutes later with its
--   deliveries and parse ("deliver, then delete"), so these are counted as
--   they finish, by statement triggers on email_deliveries and
--   request_parses: a delivery that leaves `pending` for `succeeded`,
--   `failed` or `skipped`, a parse that leaves `pending` for `done` or
--   `failed`, with the pages it added (`pages` is a running total that a
--   redo keeps, so a replay counts as a parse but never counts its pages
--   twice). A delivery queued already `failed` (too many waiting for one
--   URL) never leaves `pending` and is not counted; one settled `skipped`
--   by a staff takedown is. A table of its own rather than more columns on
--   endpoint_daily_stats, which every capture updates: a worker settling
--   deliveries never waits on a capture's row lock. Rows are upserted in
--   endpoint order, so two settling statements cannot deadlock on them. Kept
--   like endpoint_daily_stats; an account's rows go with it.
--
-- analytics_daily_accounts(day): also returns deliveries_succeeded,
--   deliveries_failed, deliveries_skipped, parses, pages_parsed and
--   daily_counts (the account's analytics_counts rows as a JSON array), and
--   lists accounts whose only activity that day was one of them. Dropped and
--   created again because its result type changes; the running release
--   ignores the new columns.
--
-- analytics_site_daily(day): the site's own day: guest endpoints created per
--   site, captures to endpoints without an account (guests and agent
--   sandboxes; an account deleted before the day is reported leaves its
--   day's captures without one too, since endpoint_daily_stats keeps them
--   with user_id set to null), and guest endpoints claimed into accounts.
--
-- analytics_report_runs: two more reports, `site_daily` and
--   `package_downloads`.
--
-- package_download_snapshots: running download totals the reporter reads
--   from sources that only give a total (GitHub release assets), one per
--   source, package and day, so a day's downloads are the difference.
--
-- All service-role only.
--
-- No transaction around the whole file: each trigger, and the report's
-- function swap, runs in a short transaction of its own, so applying it never
-- holds a lock on users (the foreign key), email_deliveries and
-- request_parses at once while captures and the workers wait on them. Every
-- statement can run again, so a file stopped halfway is applied by running it
-- again.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Counts kept in memory by the web app
-- ---------------------------------------------------------------------------

create table if not exists public.analytics_counts (
  user_id uuid not null,
  day     date not null,
  metric  text not null,
  client  text not null,
  key     text not null,
  count   bigint not null default 0,
  primary key (user_id, day, metric, client, key),
  constraint analytics_counts_metric check (metric in ('mcp_tool', 'refused', 'rate_limited', 'guest')),
  constraint analytics_counts_client check (char_length(client) between 1 and 32),
  constraint analytics_counts_key check (key ~ '^[a-z0-9][a-z0-9_.-]{0,47}$'),
  constraint analytics_counts_positive check (count >= 0)
);

create index if not exists analytics_counts_day on public.analytics_counts (day);

alter table public.analytics_counts enable row level security;
revoke all on table public.analytics_counts from anon, authenticated;

create or replace function public.analytics_add_counts(p_rows jsonb)
returns void
language sql
set search_path = ''
as $$
  insert into public.analytics_counts as t (user_id, day, metric, client, key, count)
  select r.user_id, r.day, r.metric, left(r.client, 32), r.key, sum(r.count)
    from jsonb_to_recordset(p_rows)
         as r(user_id uuid, day date, metric text, client text, key text, count bigint)
   where r.count > 0
     and r.client <> ''
     and r.metric in ('mcp_tool', 'refused', 'rate_limited', 'guest')
     and r.key ~ '^[a-z0-9][a-z0-9_.-]{0,47}$'
   group by r.user_id, r.day, r.metric, left(r.client, 32), r.key
  on conflict (user_id, day, metric, client, key) do update set count = t.count + excluded.count;
$$;

revoke all on function public.analytics_add_counts(jsonb) from public, anon, authenticated;
grant execute on function public.analytics_add_counts(jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- Deliveries and parses, counted as they finish
-- ---------------------------------------------------------------------------

create table if not exists public.endpoint_daily_work (
  endpoint_id          uuid not null,
  day                  date not null,
  user_id              uuid references public.users(id) on delete cascade,
  deliveries_succeeded integer not null default 0 check (deliveries_succeeded >= 0),
  deliveries_failed    integer not null default 0 check (deliveries_failed >= 0),
  deliveries_skipped   integer not null default 0 check (deliveries_skipped >= 0),
  parses               integer not null default 0 check (parses >= 0),
  pages_parsed         integer not null default 0 check (pages_parsed >= 0),
  primary key (endpoint_id, day)
);

create index if not exists endpoint_daily_work_user
  on public.endpoint_daily_work (user_id, day) where user_id is not null;
create index if not exists endpoint_daily_work_day on public.endpoint_daily_work (day);

alter table public.endpoint_daily_work enable row level security;
revoke all on table public.endpoint_daily_work from anon, authenticated;

create or replace function public.count_finished_deliveries()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.endpoint_daily_work as w
    (endpoint_id, day, user_id, deliveries_succeeded, deliveries_failed, deliveries_skipped)
  select f.endpoint_id, (now() at time zone 'UTC')::date, e.user_id,
         f.succeeded, f.failed, f.skipped
    from (
      select n.endpoint_id,
             count(*) filter (where n.status = 'succeeded')::integer as succeeded,
             count(*) filter (where n.status = 'failed')::integer as failed,
             count(*) filter (where n.status = 'skipped')::integer as skipped
        from finished_new n
        join finished_old o on o.id = n.id
       where o.status = 'pending' and n.status in ('succeeded', 'failed', 'skipped')
       group by n.endpoint_id
    ) f
    left join public.endpoints e on e.id = f.endpoint_id
   order by f.endpoint_id
  on conflict (endpoint_id, day) do update
    set deliveries_succeeded = w.deliveries_succeeded + excluded.deliveries_succeeded,
        deliveries_failed = w.deliveries_failed + excluded.deliveries_failed,
        deliveries_skipped = w.deliveries_skipped + excluded.deliveries_skipped,
        user_id = coalesce(excluded.user_id, w.user_id);
  return null;
end;
$$;

revoke all on function public.count_finished_deliveries() from public, anon, authenticated;

begin;
drop trigger if exists email_deliveries_count_finished on public.email_deliveries;
create trigger email_deliveries_count_finished
  after update on public.email_deliveries
  referencing old table as finished_old new table as finished_new
  for each statement execute function public.count_finished_deliveries();
commit;

create or replace function public.count_finished_parses()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.endpoint_daily_work as w (endpoint_id, day, user_id, parses, pages_parsed)
  select f.endpoint_id, (now() at time zone 'UTC')::date, e.user_id, f.parses, f.pages
    from (
      select n.endpoint_id,
             count(*)::integer as parses,
             least(sum(greatest(n.pages - o.pages, 0)), 2147483647)::integer as pages
        from finished_new n
        join finished_old o on o.request_id = n.request_id
       where o.status = 'pending' and n.status in ('done', 'failed')
       group by n.endpoint_id
    ) f
    left join public.endpoints e on e.id = f.endpoint_id
   order by f.endpoint_id
  on conflict (endpoint_id, day) do update
    set parses = w.parses + excluded.parses,
        pages_parsed = least(w.pages_parsed::bigint + excluded.pages_parsed, 2147483647)::integer,
        user_id = coalesce(excluded.user_id, w.user_id);
  return null;
end;
$$;

revoke all on function public.count_finished_parses() from public, anon, authenticated;

begin;
drop trigger if exists request_parses_count_finished on public.request_parses;
create trigger request_parses_count_finished
  after update on public.request_parses
  referencing old table as finished_old new table as finished_new
  for each statement execute function public.count_finished_parses();
commit;

-- ---------------------------------------------------------------------------
-- Package downloads that come only as running totals
-- ---------------------------------------------------------------------------

create table if not exists public.package_download_snapshots (
  source  text not null check (char_length(source) between 1 and 32),
  package text not null check (char_length(package) between 1 and 100),
  day     date not null,
  total   bigint not null check (total >= 0),
  primary key (source, package, day)
);

alter table public.package_download_snapshots enable row level security;
revoke all on table public.package_download_snapshots from anon, authenticated;

-- ---------------------------------------------------------------------------
-- The reports
-- ---------------------------------------------------------------------------

-- Two more reports claim their periods: the site's day and package downloads.
begin;
alter table public.analytics_report_runs
  drop constraint if exists analytics_report_runs_report;
alter table public.analytics_report_runs
  add constraint analytics_report_runs_report
  check (report in ('signups', 'daily_usage', 'site_daily', 'package_downloads'));
commit;

begin;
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
  deliveries_succeeded bigint,
  deliveries_failed bigint,
  deliveries_skipped bigint,
  parses bigint,
  pages_parsed bigint,
  daily_counts jsonb,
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
  work as (
    select w.user_id,
           sum(w.deliveries_succeeded)::bigint as deliveries_succeeded,
           sum(w.deliveries_failed)::bigint as deliveries_failed,
           sum(w.deliveries_skipped)::bigint as deliveries_skipped,
           sum(w.parses)::bigint as parses,
           sum(w.pages_parsed)::bigint as pages_parsed
      from public.endpoint_daily_work w
     where w.day = p_day and w.user_id is not null
     group by w.user_id
  ),
  counted as (
    select c.user_id,
           jsonb_agg(
             jsonb_build_object('metric', c.metric, 'client', c.client, 'key', c.key, 'count', c.count)
             order by c.metric, c.client, c.key
           ) as daily_counts
      from public.analytics_counts c
     where c.day = p_day and c.user_id <> '00000000-0000-0000-0000-000000000000'::uuid
     group by c.user_id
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
    select w.user_id from work w
    union
    select c.user_id from counted c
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
         coalesce(w.deliveries_succeeded, 0),
         coalesce(w.deliveries_failed, 0),
         coalesce(w.deliveries_skipped, 0),
         coalesce(w.parses, 0),
         coalesce(w.pages_parsed, 0),
         coalesce(c.daily_counts, '[]'::jsonb),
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
    left join work w on w.user_id = u.id
    left join counted c on c.user_id = u.id
   order by u.id;
$$;

revoke all on function public.analytics_daily_accounts(date) from public, anon, authenticated;
grant execute on function public.analytics_daily_accounts(date) to service_role;
commit;

create or replace function public.analytics_site_daily(p_day date)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with day_bounds as (
    select p_day::timestamp at time zone 'UTC' as day_start,
           (p_day + 1)::timestamp at time zone 'UTC' as day_end
  )
  select jsonb_build_object(
    'guest_endpoints_created',
    coalesce((
      select jsonb_object_agg(c.client, c.count)
        from public.analytics_counts c
       where c.day = p_day
         and c.user_id = '00000000-0000-0000-0000-000000000000'::uuid
         and c.metric = 'guest' and c.key = 'endpoint_created'
    ), '{}'::jsonb),
    'ownerless_captures',
    coalesce((
      select sum(s.captured)
        from public.endpoint_daily_stats s
       where s.day = p_day and s.user_id is null and s.team_id is null
    ), 0),
    'endpoints_claimed',
    (
      select count(*)
        from public.audit_events a, day_bounds b
       where a.occurred_at >= b.day_start and a.occurred_at < b.day_end
         and a.action = 'endpoint.claimed' and a.outcome = 'ok'
    )
  );
$$;

revoke all on function public.analytics_site_daily(date) from public, anon, authenticated;
grant execute on function public.analytics_site_daily(date) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'analytics-counts-cleanup';
select cron.schedule(
  'analytics-counts-cleanup',
  '43 3 * * *',
  $$delete from public.analytics_counts where day < current_date - 35$$
);

notify pgrst, 'reload schema';
