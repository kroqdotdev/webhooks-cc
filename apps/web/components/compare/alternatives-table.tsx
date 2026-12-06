import { ComparisonTable } from "@/components/compare/comparison-table";
import type { ToolAlternative } from "@/lib/compare-alternatives";
import { COMPARE_UPDATED, longDate } from "@/lib/seo";

/**
 * A table of the tools people weigh for one job, one row each (what it is,
 * how to start, the fact that decides most choices), with each tool's own
 * source listed under it. Used where a search asks for "X alternatives".
 */
export function AlternativesTable({
  alternatives,
  className,
}: {
  alternatives: readonly ToolAlternative[];
  className?: string;
}) {
  const rows = alternatives.map((tool) => [tool.name, tool.what, tool.start, tool.note] as const);
  return (
    <div className={className}>
      <ComparisonTable
        firstColumn="Tool"
        tools={[{ name: "What it is" }, { name: "To start" }, { name: "Good to know" }]}
        rows={rows}
        minWidth="min-w-[40rem]"
        className="mb-3"
      />
      <p className="text-sm text-muted-foreground">
        Read on each tool&apos;s own site on {longDate(COMPARE_UPDATED)}:{" "}
        <SourceLinks links={alternatives.map((tool) => [tool.source.label, tool.source.href])} />.
      </p>
    </div>
  );
}

/** Source links as a comma-separated run of text: [label, href] pairs. */
export function SourceLinks({ links }: { links: readonly (readonly [string, string])[] }) {
  return links.map(([label, href], i) => (
    <span key={href}>
      {i > 0 && ", "}
      <a href={href} className="font-semibold hover:text-primary transition-colors" rel="noopener">
        {label}
      </a>
    </span>
  ));
}
