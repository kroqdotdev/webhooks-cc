-- 00128: a switch that stops holding request lists open
--
-- `wait=` on GET /api/endpoints/{slug}/requests holds a call open until a
-- request arrives (apps/web/lib/waits). Staff can turn that off for everyone
-- from /ops/switches, without a deploy: with `held_waits` off, `wait` is
-- ignored, calls answer at once, and clients poll as they did before. Calls
-- already held end within seconds.
--
-- The web app works before this migration: a missing switch row reads as
-- on, so calls are held, but turning the switch off fails, because the
-- CHECK below does not allow its name yet. Apply this before the release.
-- An older web app never reads the row.
--
-- Nothing else changes. To undo it, delete the row and put back the CHECK
-- from 00122.
--
-- Re-runnable. Apply in autocommit mode.
-- ============================================================================

alter table public.ops_switches
  drop constraint if exists ops_switches_name,
  add constraint ops_switches_name check (name in ('ai_assists', 'tools_send', 'held_waits'));

insert into public.ops_switches (name) values ('held_waits')
on conflict (name) do nothing;
