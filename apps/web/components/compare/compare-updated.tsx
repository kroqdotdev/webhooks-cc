import { COMPARE_UPDATED, isoDate, longDate } from "@/lib/seo";
import { JsonLd, webPageSchema } from "@/lib/schemas";

/**
 * The line above a compare page's heading, "Comparison · Updated 4 December
 * 2026", and the same date as the page's dateModified. A compare page shows
 * COMPARE_UPDATED (lib/seo.ts), the day its vendor facts were last checked on
 * the vendors' own sites, unless it passes a later day of its own (a pair
 * reread since: comparePairUpdated).
 */
export function CompareUpdated({
  path,
  name,
  updated = COMPARE_UPDATED,
}: {
  path: string;
  name: string;
  updated?: Date;
}) {
  return (
    <>
      <JsonLd data={webPageSchema({ path, name, dateModified: updated })} />
      <p className="text-xs font-bold text-muted-foreground mb-3">
        Comparison · Updated <time dateTime={isoDate(updated)}>{longDate(updated)}</time>
      </p>
    </>
  );
}
