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
