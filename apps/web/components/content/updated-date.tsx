import { isoDate, longDate } from "@/lib/seo";
import { cn } from "@/lib/utils";

/**
 * "Updated 4 December 2026" under a page heading, with a machine-readable
 * <time>. Pair it with webPageSchema() carrying the same date.
 */
export function UpdatedDate({
  date,
  label = "Updated",
  className,
}: {
  date: Date | string;
  label?: string;
  className?: string;
}) {
  return (
    <p className={cn("text-xs font-bold text-muted-foreground", className)}>
      {label} <time dateTime={isoDate(date)}>{longDate(date)}</time>
    </p>
  );
}
