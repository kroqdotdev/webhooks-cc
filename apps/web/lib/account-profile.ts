import type { Database } from "@/lib/supabase/database";

type UserRow = Database["public"]["Tables"]["users"]["Row"];

const COLUMNS = [
  "id",
  "email",
  "name",
  "image",
  "plan",
  "requests_used",
  "request_limit",
  "period_start",
  "period_end",
  "cancel_at_period_end",
  "subscription_status",
  "polar_subscription_id",
  "block_requests",
  "credit_requests",
  "overage_active",
  "overage_max",
  "overage_used",
  "overage_period_start",
  "billing_interval",
  "billing_period_end",
  "pending_plan",
  "pending_interval",
  "retention_floor_days",
  "retention_floor_until",
  "comp_until",
] as const satisfies readonly (keyof UserRow)[];

export type AccountProfile = Pick<UserRow, (typeof COLUMNS)[number]>;

export const ACCOUNT_PROFILE_SELECT = COLUMNS.join(", ");
