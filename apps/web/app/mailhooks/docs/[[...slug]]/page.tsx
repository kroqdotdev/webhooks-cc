import type { Metadata } from "next";
import {
  DocPage,
  docMetadata,
  docStaticParams,
  type DocPageProps,
} from "@/components/docs/doc-page";

// The same docs as webhooks.cc's /docs (app/docs), at the same paths on
// mailhooks.cc. Every doc is known at build time; anything else is
// mailhooks.cc's 404 page.
export const dynamicParams = false;

export const generateStaticParams = docStaticParams;

// One canonical URL for each doc, on webhooks.cc. The canonical alone did not
// keep this copy out of the index: Google indexed mailhooks.cc's copy in place
// of webhooks.cc's for some docs. noindex keeps it out; follow keeps its links
// counting.
export async function generateMetadata(props: DocPageProps): Promise<Metadata> {
  const metadata = await docMetadata(props, { absoluteCanonical: true });
  return { ...metadata, robots: { index: false, follow: true } };
}

export default function MailhooksDocsPage(props: DocPageProps) {
  return <DocPage {...props} />;
}
