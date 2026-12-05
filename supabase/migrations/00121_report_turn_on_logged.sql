-- A report's turn-on, logged in the same transaction.
--
-- The report route turned the endpoint back on (ops_set_endpoint_disabled)
-- and wrote the moderation log row afterwards, best effort. A turn-on with
-- no log row leaves the report's turn_off as the last word on the endpoint:
-- once the endpoint is deleted, ops_child_abuse_hold() reads that takedown
-- as never undone, and when the report was about child sexual abuse every
-- later statement to the owner is held back for good. This function turns
-- the endpoint on, clears a failed delete's mark on the report and writes
-- the log row together, so either all of it happens or none of it.
--
-- Answers:
--   {status: 'not_found'}                      no such endpoint report
--   {status: 'no_endpoint'}                    the endpoint is gone
--   {status: 'unchanged', disabled_reason, deleting}
--                                              nothing a report turned off
--                                              to turn on (off for another
--                                              reason, or on), or a delete
--                                              under way holds it off
--   {status: 'ok', log_id, held_by_suspension} turned on, or left off only
--                                              for the account's suspension
--
-- Locks follow ops_act_on_report(): the account and the endpoint (inside
-- ops_set_endpoint_disabled), then the report, so the two never deadlock.
-- Re-runnable; service role only.

create or replace function public.ops_turn_on_for_report(
  p_report_id uuid,
  p_staff_id  uuid,
  p_reason    text default null
)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_report   public.abuse_reports%rowtype;
  v_endpoint record;
  v_log      bigint;
begin
  select * into v_report from public.abuse_reports
   where id = p_report_id and target = 'endpoint';
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_report.endpoint_id is null then
    return jsonb_build_object('status', 'no_endpoint');
  end if;

  if not public.ops_set_endpoint_disabled(v_report.endpoint_id, false, 'abuse') then
    select e.disabled_reason into v_endpoint
      from public.endpoints e where e.id = v_report.endpoint_id;
    if not found then
      return jsonb_build_object('status', 'no_endpoint');
    end if;
    return jsonb_build_object(
      'status', 'unchanged',
      'disabled_reason', v_endpoint.disabled_reason,
      'deleting', exists (select 1 from public.endpoint_deletions d
                           where d.endpoint_id = v_report.endpoint_id
                             and d.failed_at is null
                             and d.started_at > now() - interval '30 minutes'));
  end if;

  select e.id, e.user_id, e.slug, e.disabled_reason into v_endpoint
    from public.endpoints e where e.id = v_report.endpoint_id;

  -- A delete that failed partway no longer stands once its endpoint is on.
  update public.abuse_reports
     set endpoint_deleted_at = null
   where id = p_report_id and endpoint_deleted_at is not null;

  insert into public.moderation_actions
    (user_id, endpoint_id, slug, action, category, reason, report_id, staff_id, owner_emailed)
  values (v_endpoint.user_id, v_endpoint.id, v_endpoint.slug, 'turn_on', null,
          left(coalesce(p_reason, 'Turned back on from the report.'), 2000),
          v_report.id, p_staff_id, false)
  returning id into v_log;

  return jsonb_build_object(
    'status', 'ok',
    'log_id', v_log,
    'held_by_suspension', v_endpoint.disabled_reason is not distinct from 'suspended');
end;
$$;

revoke all on function public.ops_turn_on_for_report(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.ops_turn_on_for_report(uuid, uuid, text) to service_role;

notify pgrst, 'reload schema';
