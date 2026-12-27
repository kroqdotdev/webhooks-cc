import { Fragment } from "react";
import Link from "next/link";

const linkClass = "font-semibold hover:text-primary transition-colors";

/** The row of links to other compare pages, as [path, label], that ends with the index. */
export function SeeAlso({ links }: { links: (readonly [string, string])[] }) {
  return (
    <p className="text-sm text-muted-foreground mb-0">
      See also:{" "}
      {links.map(([href, label]) => (
        <Fragment key={href}>
          <Link href={href} className={linkClass}>
            {label}
          </Link>
          {" · "}
        </Fragment>
      ))}
      <Link href="/compare" className={linkClass}>
        All comparisons
      </Link>
    </p>
  );
}
