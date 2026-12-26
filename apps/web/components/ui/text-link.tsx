import Link from "next/link";

/** A text link in the pages' link style. */
export function TextLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="font-bold text-primary hover:underline">
      {children}
    </Link>
  );
}
