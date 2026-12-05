import { COMPARE_UPDATED, isoDate, longDate } from "@/lib/seo";
import { JsonLd, webPageSchema } from "@/lib/schemas";

/**
 * The line above a compare page's heading, "Comparison · Updated 4 December
 * 2026", and the same date as the page's dateModified. Every compare page
 * shows COMPARE_UPDATED (lib/seo.ts), the day its vendor facts were last
 * checked on the vendors' own sites.
 */
export function CompareUpdated({ path, name }: { path: string; name: string }) {
  return (
    <>
      <JsonLd data={webPageSchema({ path, name, dateModified: COMPARE_UPDATED })} />
      <p className="text-xs font-bold text-muted-foreground mb-3">
        Comparison · Updated{" "}
        <time dateTime={isoDate(COMPARE_UPDATED)}>{longDate(COMPARE_UPDATED)}</time>
      </p>
    </>
  );
}
