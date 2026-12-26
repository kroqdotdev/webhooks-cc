import { CompareUpdated } from "@/components/compare/compare-updated";
import { JsonLd, breadcrumbSchema, faqSchema } from "@/lib/schemas";

/**
 * The frame of a compare page: its breadcrumb and FAQ schemas, the updated line
 * and the heading, around the page's own sections. `updated` as CompareUpdated.
 */
export function CompareFrame({
  path,
  breadcrumb,
  heading,
  faq,
  updated,
  children,
}: {
  path: string;
  /** The page's name in the breadcrumb, shorter than its heading. */
  breadcrumb: string;
  heading: string;
  faq: readonly { question: string; answer: string }[];
  updated?: Date;
  children: React.ReactNode;
}) {
  return (
    <main className="min-h-screen pt-12 pb-20 px-4">
      <JsonLd
        data={breadcrumbSchema([
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
          { name: breadcrumb, path },
        ])}
      />
      <JsonLd data={faqSchema([...faq])} />

      <article className="max-w-4xl mx-auto">
        <CompareUpdated path={path} name={heading} updated={updated} />
        <h1 className="text-4xl md:text-5xl font-bold mb-4">{heading}</h1>
        {children}
      </article>
    </main>
  );
}
