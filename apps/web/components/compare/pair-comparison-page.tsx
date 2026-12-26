import Link from "next/link";
import { comparePairUpdated, createPageMetadata, longDate } from "@/lib/seo";
import { ComparisonCTA } from "@/components/compare/comparison-cta";
import { CompareFaq } from "@/components/compare/compare-faq";
import { CompareFrame } from "@/components/compare/compare-frame";
import { SeeAlso } from "@/components/compare/see-also";
import { ComparisonTable } from "@/components/compare/comparison-table";
import { Card } from "@/components/ui/card";
import { TEMPLATE_PROVIDER_COUNT } from "@/lib/provider-count";
import {
  COMPARE_PAIRS,
  comparePairName,
  type ComparePair,
  type ComparePairTool,
} from "@/lib/compare-pairs";

const linkClass = "font-semibold hover:text-primary transition-colors";

/** The metadata of a pair page, from its entry in lib/compare-pairs.ts. */
export function pairPageMetadata(pair: ComparePair) {
  return createPageMetadata({
    title: pair.title,
    description: pair.description,
    path: `/compare/${pair.slug}`,
    keywords: pair.keywords,
  });
}

function ToolCard({ tool }: { tool: ComparePairTool }) {
  return (
    <Card>
      <h3 className="text-lg font-bold mb-2">{tool.name}</h3>
      <p className="text-muted-foreground">{tool.about}</p>
    </Card>
  );
}

function PickCard({ tool }: { tool: ComparePairTool }) {
  return (
    <Card>
      <h3 className="text-xl font-bold mb-3">Pick {tool.name} when</h3>
      <ul className="list-disc list-inside text-muted-foreground space-y-1.5">
        {tool.pick.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </Card>
  );
}

/**
 * An "X vs Y" page: two other tools compared with each other, then where
 * webhooks.cc fits. The same parts and classes as the /compare/<tool> pages.
 */
export function PairComparisonPage({ pair }: { pair: ComparePair }) {
  const name = comparePairName(pair);
  const updated = comparePairUpdated(pair);
  const others = COMPARE_PAIRS.filter(
    (other) =>
      other.slug !== pair.slug &&
      [other.a.name, other.b.name].some((tool) => tool === pair.a.name || tool === pair.b.name)
  );

  return (
    <CompareFrame
      path={`/compare/${pair.slug}`}
      breadcrumb={name}
      heading={name}
      faq={pair.faq}
      updated={updated}
    >
      <p className="text-lg text-muted-foreground mb-10">{pair.intro}</p>

      <h2 className="text-2xl font-bold mb-4">What each one is for</h2>
      <div className="grid md:grid-cols-2 gap-4 mb-10">
        <ToolCard tool={pair.a} />
        <ToolCard tool={pair.b} />
      </div>

      <h2 className="text-2xl font-bold mb-4">Features and pricing</h2>
      <ComparisonTable
        tools={[{ name: pair.a.name }, { name: pair.b.name }]}
        rows={pair.rows}
        className="mb-3"
      />
      <p className="text-sm text-muted-foreground mb-10">
        {pair.sources}, on {longDate(updated)}; &quot;not documented&quot; means we did not find it
        there. Check their pricing before you buy.
      </p>

      <h2 className="text-2xl font-bold mb-4">When to pick which</h2>
      <div className="grid md:grid-cols-2 gap-4 mb-10">
        <PickCard tool={pair.a} />
        <PickCard tool={pair.b} />
      </div>

      {/* Using them together, for pairs people combine */}
      {pair.together && (
        <>
          <h2 className="text-2xl font-bold mb-4">
            Using {pair.a.name} and {pair.b.name} together
          </h2>
          <div className="space-y-4 text-muted-foreground mb-10">
            {pair.together.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </>
      )}

      <h2 className="text-2xl font-bold mb-4">Where webhooks.cc fits</h2>
      <div className="space-y-4 text-muted-foreground mb-4">
        {pair.fit.map((paragraph) => (
          <p key={paragraph}>
            {paragraph.replaceAll("{providers}", String(TEMPLATE_PROVIDER_COUNT))}
          </p>
        ))}
      </div>
      <p className="text-sm text-muted-foreground mb-10">
        {pair.fitLinks.map((link, i) => (
          <span key={link.href}>
            {i > 0 && " · "}
            <Link href={link.href} className={linkClass}>
              {link.label}
            </Link>
          </span>
        ))}
      </p>

      <ComparisonCTA compact />

      <CompareFaq items={pair.faq} />

      <SeeAlso links={others.map((other) => [`/compare/${other.slug}`, comparePairName(other)])} />

      <ComparisonCTA heading={pair.ctaHeading} />
    </CompareFrame>
  );
}
