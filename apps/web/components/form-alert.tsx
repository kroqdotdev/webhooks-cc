import { cn } from "@/lib/utils";
import type { NetworkNotice } from "@/lib/device-login-notice";

/** Why a form or a request was refused, in a bordered box. */
export function FormAlert({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "text-sm text-destructive-ink bg-destructive/10 border border-destructive/40 rounded-md p-3",
        className
      )}
      role="alert"
    >
      {children}
    </div>
  );
}

/** Where a request came from, when there is something to say about it. */
export function NetworkNoticeBox({ notice }: { notice: NetworkNotice }) {
  if (!notice) return null;
  if (notice.level === "warning") return <FormAlert className="mb-4">{notice.text}</FormAlert>;
  return (
    <div className="text-sm border rounded-md p-3 mb-4" role="note">
      {notice.text}
    </div>
  );
}
