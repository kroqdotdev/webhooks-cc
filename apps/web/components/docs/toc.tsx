"use client";

import { useState, useEffect, useRef } from "react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { ChevronDown, Star } from "lucide-react";
import { GITHUB_REPO_URL } from "@/lib/github";
import { SITE_HEADER_HEIGHT, siteHeaderTop } from "@/lib/announcements";

export interface TocItem {
  id: string;
  text: string;
  level: 2 | 3;
}

/** Lays the table of contents out around the article (`children`): beside it on wide screens, above it on tablets. */
export function TableOfContents({
  headings,
  children,
}: {
  headings: TocItem[];
  children: React.ReactNode;
}) {
  const [activeId, setActiveId] = useState<string>("");
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    const elements = headings
      .map((h) => document.getElementById(h.id))
      .filter(Boolean) as HTMLElement[];

    if (elements.length === 0) return;

    observerRef.current = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((e) => e.isIntersecting);
        if (visible) {
          setActiveId(visible.target.id);
        }
      },
      { rootMargin: "-96px 0px -70% 0px" }
    );

    elements.forEach((el) => observerRef.current?.observe(el));

    return () => observerRef.current?.disconnect();
  }, [headings]);

  if (headings.length < 3) return children;

  // Sticks just below the header, which itself sits below the fixed banners.
  const top = `calc(${siteHeaderTop()} + ${SITE_HEADER_HEIGHT} + 1.5rem)`;

  return (
    <>
      {/* Tablet: collapsible dropdown above the article */}
      <MobileToc headings={headings} activeId={activeId} />

      {children}

      {/* Desktop: sticky sidebar */}
      <aside
        className="hidden xl:block w-48 shrink-0 sticky self-start overflow-y-auto"
        style={{ top, maxHeight: `calc(100vh - ${top} - 1rem)` }}
      >
        <p className="text-xs font-bold text-muted-foreground mb-3">On this page</p>
        <nav aria-label="Table of contents">
          <ul className="space-y-1.5 text-sm">
            {headings.map((h) => (
              <li key={h.id}>
                <a
                  href={`#${h.id}`}
                  className={cn(
                    "block py-0.5 transition-colors",
                    h.level === 3 ? "pl-3" : "pl-0",
                    activeId === h.id
                      ? "text-foreground font-bold"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {h.text}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-6 pt-4 border-t flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          <Star aria-hidden className="h-3.5 w-3.5" />
          Star on GitHub
        </a>
      </aside>
    </>
  );
}

function MobileToc({ headings, activeId }: { headings: TocItem[]; activeId: string }) {
  const [open, setOpen] = useState(false);

  if (headings.length < 3) return null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      // It leads the article, and search results would start with its label.
      data-pagefind-ignore
      className="hidden md:block xl:hidden max-w-3xl mb-6 rounded-lg border bg-card"
    >
      <CollapsibleTrigger className="group flex w-full items-center justify-between px-4 py-2.5 text-sm font-bold cursor-pointer">
        On this page
        <ChevronDown className="h-4 w-4 transition-transform group-data-panel-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <nav className="px-4 pb-3 border-t" aria-label="Table of contents">
          <ul className="space-y-1.5 text-sm pt-2">
            {headings.map((h) => (
              <li key={h.id}>
                <a
                  href={`#${h.id}`}
                  onClick={() => setOpen(false)}
                  className={cn(
                    "block py-0.5 transition-colors",
                    h.level === 3 ? "pl-3" : "pl-0",
                    activeId === h.id
                      ? "text-foreground font-bold"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {h.text}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </CollapsiblePanel>
    </Collapsible>
  );
}
