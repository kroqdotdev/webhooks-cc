import Link from "next/link";

/** A text link in the pages' link style. */
export function TextLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="font-bold text-primary hover:underline">
      {children}
    </Link>
  );
}

/** A link to another site, usually the source of a fact, in the same style. */
export function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} rel="noopener" className="font-bold text-primary hover:underline">
      {children}
    </a>
  );
}
