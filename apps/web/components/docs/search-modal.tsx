"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Dialog,
  DialogBackdrop,
  DialogPopup,
  DialogPortal,
  DialogTitle,
} from "@/components/ui/dialog";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { isDocsSearchUrl, normalizePagefindUrl } from "@/lib/docs-search";

interface SearchResult {
  url: string;
  title: string;
  excerpt: string;
  section?: string;
}

export function SearchModal() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  /** Null until a search has answered. */
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [pagefind, setPagefind] = useState<any>(null);
  /** The index or a result could not be fetched. Opening the box tries again. */
  const [unavailable, setUnavailable] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();

  // Load Pagefind on first open
  useEffect(() => {
    if (!open || pagefind) return;

    async function loadPagefind() {
      try {
        // @ts-expect-error -- Pagefind is generated at build time, not a real module
        const pf = await import(/* webpackIgnore: true */ "/_pagefind/pagefind.js");
        await pf.init();
        setPagefind(pf);
      } catch {
        console.debug("Pagefind not available — search disabled");
        setUnavailable(true);
      }
    }

    loadPagefind();
  }, [open, pagefind]);

  // Keyboard shortcut: Cmd+K / Ctrl+K
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(true);
      }
    }

    // Escape, focus trapping and focus return come from the dialog itself.
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Listen for sidebar search button click
  useEffect(() => {
    function handleOpen() {
      setOpen(true);
    }

    window.addEventListener("open-docs-search", handleOpen);
    return () => window.removeEventListener("open-docs-search", handleOpen);
  }, []);

  // Focus input when modal opens
  useEffect(() => {
    if (open) {
      inputRef.current?.focus();
      setQuery("");
      setResults(null);
      setUnavailable(false);
      setActiveIndex(0);
    }
  }, [open]);

  const search = useCallback(
    async (q: string) => {
      if (!pagefind || q.length < 2) {
        setResults(null);
        return;
      }

      const searchResult = await pagefind.search(q);
      const items: SearchResult[] = [];

      for (const result of searchResult.results) {
        if (items.length === 8) break;

        const data = await result.data();
        const url = normalizePagefindUrl(data.url);

        if (!isDocsSearchUrl(url)) {
          continue;
        }

        items.push({
          url,
          title: data.meta?.title ?? url,
          excerpt: data.excerpt ?? "",
          section: data.meta?.section,
        });
      }

      setResults(items);
      setUnavailable(false);
      setActiveIndex(0);
    },
    [pagefind]
  );

  // Debounced, and run again once Pagefind has loaded: a query typed before that found nothing.
  useEffect(() => {
    const timer = setTimeout(() => {
      // A result's file can be gone (a deploy since this page loaded), or the network.
      search(query).catch(() => {
        setResults(null);
        setUnavailable(true);
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [query, search]);

  const found = results ?? [];

  function navigate(url: string) {
    setOpen(false);
    router.push(url);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, found.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && found[activeIndex]) {
      e.preventDefault();
      navigate(found[activeIndex].url);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPortal>
        <DialogBackdrop className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm" />
        <DialogPopup
          initialFocus={inputRef}
          className="fixed left-1/2 top-[15vh] z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 rounded-lg border border-border bg-background shadow-float"
        >
          <DialogTitle className="sr-only">Search documentation</DialogTitle>
          {/* Input */}
          <div className="flex items-center border-b px-4">
            <Search className="h-5 w-5 text-muted-foreground shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Search docs..."
              aria-label="Search docs"
              className="flex-1 px-3 py-3 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground"
            />
            <button
              onClick={() => setOpen(false)}
              type="button"
              aria-label="Close search"
              className="p-1 text-muted-foreground hover:text-foreground cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Results */}
          {found.length > 0 && (
            <ul className="max-h-80 overflow-y-auto py-2">
              {found.map((result, i) => (
                <li key={result.url}>
                  <button
                    onClick={() => navigate(result.url)}
                    type="button"
                    className={cn(
                      "w-full text-left px-4 py-3 cursor-pointer transition-colors",
                      i === activeIndex
                        ? "bg-muted border-l-4 border-l-primary"
                        : "hover:bg-muted/50"
                    )}
                  >
                    <p className="font-bold text-sm">{result.title}</p>
                    {result.section && (
                      <p className="text-xs text-muted-foreground">{result.section}</p>
                    )}
                    <p
                      className="text-sm text-muted-foreground mt-1 line-clamp-2 [&>mark]:bg-primary/20 [&>mark]:text-foreground"
                      dangerouslySetInnerHTML={{ __html: result.excerpt }}
                    />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {/* Empty state */}
          {query.length >= 2 && results?.length === 0 && (
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              No results for &ldquo;{query}&rdquo;
            </div>
          )}

          {/* Nothing answered yet, or it failed */}
          {query.length >= 2 && !results && (
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              {!unavailable
                ? "Loading search..."
                : process.env.NODE_ENV === "production"
                  ? "Search did not load. Reload the page to try again."
                  : "Search is available in production builds."}
            </div>
          )}

          {/* Footer hint */}
          <div className="flex items-center gap-4 px-4 py-2 border-t text-xs text-muted-foreground">
            <span>
              <kbd className="rounded-sm border border-foreground/30 px-1 py-0.5 font-mono">↑↓</kbd>{" "}
              navigate
            </span>
            <span>
              <kbd className="rounded-sm border border-foreground/30 px-1 py-0.5 font-mono">↵</kbd>{" "}
              open
            </span>
            <span>
              <kbd className="rounded-sm border border-foreground/30 px-1 py-0.5 font-mono">
                esc
              </kbd>{" "}
              close
            </span>
          </div>
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}
