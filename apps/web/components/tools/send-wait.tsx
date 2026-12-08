"use client";

import { useState } from "react";
import { describeWait } from "@/lib/tools/send-limit";

/** The page's own pace on sends, said while Send waits (lib/tools/send-limit.ts). */
export function SendWait({ id, wait }: { id: string; wait: number }) {
  return (
    <p id={id} data-testid="tool-send-wait" className="text-sm">
      <span className="font-medium">Slow down: you can send again in {describeWait(wait)}.</span>{" "}
      <span className="text-muted-foreground">
        Each message lands in a real channel, so the tester limits how fast it sends.
      </span>
    </p>
  );
}

/**
 * Tells a screen reader when sending pauses and when it may go again, once
 * each: the countdown itself is not a live region, since it would be read
 * out every second. Keep it mounted, so the change is heard.
 */
export function SendWaitStatus({ waiting }: { waiting: boolean }) {
  // Set during render, React's pattern for state that follows a prop.
  const [hasWaited, setHasWaited] = useState(false);
  if (waiting && !hasWaited) setHasWaited(true);
  const said = waiting ? "Sending is paused for a moment." : hasWaited ? "You can send again." : "";
  return (
    <p aria-live="polite" className="sr-only">
      {said}
    </p>
  );
}
