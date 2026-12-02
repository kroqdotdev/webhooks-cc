import { OctagonAlert } from "lucide-react";

/**
 * Shown on an endpoint staff turned off after a report of abuse or an account
 * suspension (migration 00114), to its owner and to team members alike. The
 * API's message (lib/turned-off.ts) in the same words, with the address as a
 * link; change them together.
 */
export function TurnedOffNotice() {
  return (
    <div
      className="shrink-0 border-b border-destructive bg-card px-4 py-2 text-sm flex items-center gap-3"
      role="status"
    >
      <OctagonAlert className="h-4 w-4 text-destructive-ink shrink-0" aria-hidden />
      <p className="flex-1 min-w-0">
        <span className="font-medium">This endpoint was turned off by webhooks.cc</span>, so it
        captures and delivers nothing. If it is yours, write to{" "}
        <a href="mailto:support@webhooks.cc" className="text-primary underline underline-offset-2">
          support@webhooks.cc
        </a>
        .
      </p>
    </div>
  );
}
