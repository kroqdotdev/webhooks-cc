"use client";

import { useRef, useState, useEffect, useCallback, useMemo } from "react";
import { cn } from "@/lib/utils";
import {
  Circle,
  ArrowUpDown,
  Search,
  X,
  Loader2,
  Star,
  StickyNote,
  BarChart3,
  List,
  GitCompareArrows,
  Clipboard,
  Paperclip,
  Check,
  Copy,
  Clock,
} from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useSite } from "@/components/providers/site-provider";
import { SignatureVerificationBadge } from "./signature-tab";
import { ProviderBadge } from "./provider-badge";
import {
  getMethodColor,
  formatTimestamp,
  formatRelativeTimestamp,
  formatBytes,
  getContentTypeLabel,
  isEmailItem,
} from "@/types/request";
import type { AnyRequestSummary, KindFilter } from "@/types/request";
import type { ParsedEmail } from "@webhooks-cc/sdk/email";
import { ResponseAnswerCompact } from "./response-answer";
import { Button } from "@/components/ui/button";
import { formatListCount } from "@/lib/dashboard-count";
import {
  formatSearchedUntil,
  searchWording,
  type SearchFailure,
  type SearchOrder,
} from "@/lib/dashboard-search";

const TS_PREF_KEY = "request_list_relative_time";

/** Extract a string ID from a RequestSummary or ClickHouseSummary. */
function getItemId(item: AnyRequestSummary): string {
  return "_id" in item ? item._id : item.id;
}

/** The rows as the list shows them: sorted, the pinned ones first, and their ids in that order. */
export function orderRows(
  requests: AnyRequestSummary[],
  sortNewest: boolean,
  pinnedIds: Set<string> = new Set()
) {
  const sorted = sortNewest ? requests : [...requests].reverse();
  const pinned = sorted.filter((r) => pinnedIds.has(getItemId(r)));
  const unpinned = pinned.length ? sorted.filter((r) => !pinnedIds.has(getItemId(r))) : sorted;
  return { pinned, unpinned, ids: [...pinned, ...unpinned].map(getItemId) };
}

interface RequestListProps {
  requests: AnyRequestSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  liveMode: boolean;
  onToggleLiveMode: () => void;
  sortNewest: boolean;
  onToggleSort: () => void;
  newCount?: number;
  onJumpToNew?: () => void;
  totalCount?: number;
  /** The count is what was found so far, not all there is: it reads "50+". */
  totalCountLowerBound?: boolean;
  methodFilter: string;
  onMethodFilterChange: (method: string) => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  /**
   * Set when the last "Load More" page stopped at the server's time budget
   * (a filter makes the list a search): how far back it read.
   */
  loadMoreSearchedUntil?: number | null;
  searchLoading?: boolean;
  searchError?: SearchFailure | null;
  /** Runs the search again after it failed. */
  onRetrySearch?: () => void;
  /**
   * Set while a search has not read the whole range: how far back it got, and
   * how to go on from there.
   */
  searchOlder?: {
    /** The way the search reads: going on means older (desc) or newer (asc). */
    order: SearchOrder;
    searchedUntil: number | null;
    loading: boolean;
    error: SearchFailure | null;
    onSearchOlder: () => void;
  } | null;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  pinnedIds?: Set<string>;
  onTogglePin?: (id: string) => void;
  noteIds?: Set<string>;
  compareId?: string | null;
  onCompareSelect?: (id: string) => void;
  viewMode?: "list" | "timeline";
  onViewModeChange?: (mode: "list" | "timeline") => void;
  timelineSlot?: React.ReactNode;
  /** Set for endpoints that receive email: shows the All / HTTP / Email switch. */
  kindFilter?: KindFilter;
  onKindFilterChange?: (kind: KindFilter) => void;
  /** The endpoint's address, shown when no email has arrived yet. */
  emailAddress?: string | null;
  /** What the layouts made of each email, by id (the rows carry no parse). */
  parsedById?: Map<string, ParsedEmail | null>;
  /** Each HTTP request's query string ("?a=b"), by id, when it has one (the rows carry none). */
  queryById?: Map<string, string>;
  /** The endpoint has layouts: an email without a result says so. */
  layoutsActive?: boolean;
  /** The time the page last looked at parses, for "reading..." (see PARSE_FRESH_MS). */
  parseNow?: number;
  /**
   * When this page saw the layouts saved, if it did: email from before that
   * was never queued for a layout, so it is not "reading...".
   */
  parseSince?: number | null;
}

/** An email that arrived this recently with no result may still be read by a layout. */
const PARSE_FRESH_MS = 2 * 60 * 1000;

const KINDS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "http", label: "HTTP" },
  { id: "email", label: "Email" },
];
/** mailhooks.cc leads with email, like its endpoint bar. */
const MAIL_KINDS: { id: KindFilter; label: string }[] = [KINDS[0], KINDS[2], KINDS[1]];

const SEARCH_BUSY_MESSAGE = "Another search is still running on this account.";

const METHODS = ["ALL", "GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const METHOD_LABELS: Record<(typeof METHODS)[number], string> = {
  ALL: "All methods",
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  PATCH: "PATCH",
  DELETE: "DELETE",
};

export function RequestList({
  requests,
  selectedId,
  onSelect,
  liveMode,
  onToggleLiveMode,
  sortNewest,
  onToggleSort,
  newCount,
  onJumpToNew,
  totalCount,
  totalCountLowerBound = false,
  methodFilter,
  onMethodFilterChange,
  searchQuery,
  onSearchQueryChange,
  onLoadMore,
  hasMore,
  loadingMore,
  loadMoreSearchedUntil = null,
  searchLoading,
  searchError,
  onRetrySearch,
  searchOlder,
  searchInputRef,
  pinnedIds,
  onTogglePin,
  noteIds,
  compareId,
  onCompareSelect,
  viewMode,
  onViewModeChange,
  timelineSlot,
  kindFilter = "all",
  onKindFilterChange,
  emailAddress,
  parsedById,
  queryById,
  layoutsActive = false,
  parseNow,
  parseSince = null,
}: RequestListProps) {
  // The mail site, or a list filtered to email, talks about emails.
  const site = useSite();
  const talksEmail = site.key === "mailhooks" || kindFilter === "email";
  const itemNoun = talksEmail ? "emails" : "requests";
  // A list of only emails (the Email filter, or a mail inbox holding nothing else)
  // drops the per-row EMAIL badge and the indent made for it.
  const onlyEmail =
    kindFilter === "email" || (site.key === "mailhooks" && requests.every(isEmailItem));
  const displayCount = totalCount ?? requests.length;
  const countLabel = formatListCount(displayCount, totalCountLowerBound);
  // A search that failed found nothing out: no count beside the error.
  const showCount = !searchError;
  const kinds = site.key === "mailhooks" ? MAIL_KINDS : KINDS;
  const internalSearchRef = useRef<HTMLInputElement>(null);
  const inputRef = searchInputRef ?? internalSearchRef;

  // Context menu: it acts on the row that was pressed (by a right click, the
  // keyboard's menu key or a long press). Pressed anywhere else in the list,
  // such as a group heading, it offers only what needs no row.
  const [ctxId, setCtxId] = useState<string | null>(null);
  const [ctxOpen, setCtxOpen] = useState(false);
  const handleCtxOpenChange = useCallback((open: boolean, details: { event?: Event }) => {
    if (open) {
      const target = details.event?.target;
      setCtxId(
        (target instanceof Element
          ? target.closest<HTMLElement>("[data-request-id]")?.dataset.requestId
          : undefined) ?? null
      );
    }
    setCtxOpen(open);
  }, []);

  const {
    pinned,
    unpinned,
    ids: orderedIds,
  } = useMemo(() => orderRows(requests, sortNewest, pinnedIds), [requests, sortNewest, pinnedIds]);

  // Shift-click compare
  const handleRowClick = useCallback(
    (e: React.MouseEvent, id: string) => {
      if (e.shiftKey && onCompareSelect) {
        e.preventDefault();
        onCompareSelect(id);
      } else {
        onSelect(id);
      }
    },
    [onSelect, onCompareSelect]
  );

  // Timestamp mode: relative vs absolute
  const [relativeTime, setRelativeTime] = useState(false);
  useEffect(() => {
    try {
      setRelativeTime(localStorage.getItem(TS_PREF_KEY) === "true");
    } catch {
      // localStorage unavailable
    }
  }, []);

  // Force re-render every 10s when in relative mode so timestamps stay fresh
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!relativeTime) return;
    const interval = setInterval(() => setTick((t) => t + 1), 10_000);
    return () => clearInterval(interval);
  }, [relativeTime]);

  const toggleTimestampMode = useCallback(() => {
    setRelativeTime((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(TS_PREF_KEY, String(next));
      } catch {
        // localStorage unavailable
      }
      return next;
    });
  }, []);

  const renderTimestamp = (ts: number) =>
    relativeTime ? formatRelativeTimestamp(ts) : formatTimestamp(ts);

  // The rows are one listbox: one tab stop (the selected row, else the first),
  // arrow keys, Home and End move the selection and focus with it.
  const listboxRef = useRef<HTMLDivElement>(null);
  const tabStopId =
    selectedId && orderedIds.includes(selectedId) ? selectedId : (orderedIds[0] ?? null);

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, id: string) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (e.shiftKey && onCompareSelect) onCompareSelect(id);
        else onSelect(id);
        return;
      }
      const index = orderedIds.indexOf(id);
      let nextIndex: number;
      switch (e.key) {
        case "ArrowDown":
          nextIndex = Math.min(index + 1, orderedIds.length - 1);
          break;
        case "ArrowUp":
          nextIndex = Math.max(index - 1, 0);
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = orderedIds.length - 1;
          break;
        default:
          return;
      }
      e.preventDefault();
      const nextId = orderedIds[nextIndex];
      if (!nextId) return;
      if (nextId !== id) onSelect(nextId);
      listboxRef.current
        ?.querySelector<HTMLElement>(`[role="option"][data-request-id="${CSS.escape(nextId)}"]`)
        ?.focus();
    },
    [orderedIds, onSelect, onCompareSelect]
  );

  const rowClass = (id: string, isComparing: boolean) =>
    cn(
      "w-full px-3 py-2 text-left cursor-pointer transition-colors border-b border-foreground/10",
      // The ring sits inside the row, so the scrolling list never clips it.
      "outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:-outline-offset-2",
      isComparing
        ? "bg-amber-100 dark:bg-amber-900/30 border-l-4 border-l-amber-500"
        : selectedId === id
          ? "bg-muted border-l-4 border-l-primary"
          : "hover:bg-muted/50 border-l-4 border-l-transparent"
    );

  const rowProps = (id: string, isComparing: boolean) => ({
    role: "option" as const,
    "aria-selected": selectedId === id,
    tabIndex: tabStopId === id ? 0 : -1,
    "data-request-id": id,
    onClick: (e: React.MouseEvent) => handleRowClick(e, id),
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => handleRowKeyDown(e, id),
    className: rowClass(id, isComparing),
  });

  const loadMoreButton = (
    <Button
      variant="surface"
      className={cn(
        "py-1.5! px-4! text-xs flex items-center gap-2",
        loadingMore && "opacity-60 cursor-not-allowed"
      )}
      onClick={onLoadMore}
      disabled={loadingMore}
    >
      {loadingMore ? (
        <>
          <Loader2 className="h-3 w-3 animate-spin" />
          Loading...
        </>
      ) : (
        "Load More"
      )}
    </Button>
  );
  const loadMore = !hasMore ? null : loadMoreSearchedUntil != null ? (
    // The last page stopped at the time budget: say how far back it read.
    <div className="px-3 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-foreground/10">
      <p className="text-xs text-muted-foreground">
        Searched back to <SearchedUntil timestamp={loadMoreSearchedUntil} />
      </p>
      {loadMoreButton}
    </div>
  ) : (
    <div className="px-3 py-3 flex justify-center border-t border-foreground/10">
      {loadMoreButton}
    </div>
  );

  // A search answers within a time budget: this row says how far it read
  // (back in time, or forward when the list sorts oldest first) and goes on
  // from there.
  const wording = searchWording(searchOlder?.order ?? "desc");
  const searchOlderRow = searchOlder ? (
    <div className="px-3 py-3 border-t border-foreground/10">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="text-xs text-muted-foreground">
          {searchOlder.searchedUntil != null ? (
            <>
              {wording.reached} <SearchedUntil timestamp={searchOlder.searchedUntil} />
            </>
          ) : (
            wording.unsearched(itemNoun)
          )}
        </p>
        <Button
          variant="surface"
          className={cn(
            "py-1.5! px-4! text-xs flex items-center gap-2",
            searchOlder.loading && "opacity-60 cursor-not-allowed"
          )}
          onClick={searchOlder.onSearchOlder}
          disabled={searchOlder.loading}
        >
          {searchOlder.loading ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin" />
              Searching...
            </>
          ) : (
            wording.action
          )}
        </Button>
      </div>
      {/* Announced when a try fails; the button stays for the next one. */}
      <p
        role="status"
        className={cn(
          "text-xs",
          searchOlder.error && "mt-2",
          searchOlder.error === "failed" ? "text-destructive-ink" : "text-muted-foreground"
        )}
      >
        {searchOlder.error === "busy"
          ? `${SEARCH_BUSY_MESSAGE} Try again in a moment.`
          : searchOlder.error === "failed"
            ? "That search did not finish. Try again."
            : null}
      </p>
    </div>
  ) : null;

  return (
    <ContextMenu open={ctxOpen} onOpenChange={handleCtxOpenChange}>
      <div className="ph-no-capture flex flex-col h-full">
        {/* Toolbar */}
        <div className="@container border-b px-3 py-2 flex items-center justify-between gap-2 shrink-0">
          {onKindFilterChange ? (
            <RadioGroup
              value={kindFilter}
              onValueChange={(next) => onKindFilterChange(next as KindFilter)}
              aria-label="Show"
              className="flex min-w-0 overflow-hidden rounded-md border"
            >
              {kinds.map((kind, index) => (
                <Radio
                  key={kind.id}
                  value={kind.id}
                  // The count is read as part of the name, not run into it ("Email1").
                  aria-label={
                    kindFilter === kind.id && showCount
                      ? `${kind.label}, ${countLabel} shown`
                      : kind.label
                  }
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1 max-md:py-2 text-xs font-bold cursor-pointer transition-colors whitespace-nowrap",
                    index > 0 && "border-l border-border",
                    kindFilter === kind.id
                      ? "bg-selected text-selected-foreground"
                      : "bg-background hover:bg-muted"
                  )}
                >
                  {kind.label}
                  {/* The count of what is shown, from the server, so only the picked kind has one. */}
                  {kindFilter === kind.id && showCount && (
                    <span
                      aria-hidden
                      className="hidden @[300px]:inline font-mono font-normal opacity-90"
                    >
                      {countLabel}
                    </span>
                  )}
                </Radio>
              ))}
            </RadioGroup>
          ) : (
            <span className="text-sm font-bold">
              {showCount ? `${countLabel} request${displayCount !== 1 ? "s" : ""}` : "Requests"}
            </span>
          )}
          <div className="flex items-center gap-2 shrink-0">
            {onViewModeChange && (
              <button
                onClick={() => onViewModeChange(viewMode === "list" ? "timeline" : "list")}
                className="p-1.5 max-md:p-2.5 hover:bg-muted transition-colors cursor-pointer rounded-md border"
                title={viewMode === "list" ? "Switch to timeline view" : "Switch to list view"}
                aria-label={viewMode === "list" ? "Switch to timeline view" : "Switch to list view"}
                aria-pressed={viewMode === "timeline"}
              >
                {viewMode === "list" ? (
                  <BarChart3 className="h-3.5 w-3.5" />
                ) : (
                  <List className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              onClick={onToggleSort}
              className="p-1.5 max-md:p-2.5 hover:bg-muted transition-colors cursor-pointer rounded-md border"
              title={sortNewest ? "Showing newest first" : "Showing oldest first"}
              aria-label={
                sortNewest
                  ? "Newest first. Switch to oldest first"
                  : "Oldest first. Switch to newest first"
              }
            >
              <ArrowUpDown className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={onToggleLiveMode}
              aria-pressed={liveMode}
              className={cn(
                "flex items-center gap-1.5 px-2 py-1 max-md:py-2 text-xs font-bold rounded-md border cursor-pointer transition-colors",
                liveMode ? "bg-primary text-primary-foreground" : "bg-background hover:bg-muted"
              )}
              title={
                liveMode
                  ? "Live mode: auto-selects new requests"
                  : "Review mode: new requests won't interrupt"
              }
            >
              <Circle
                className={cn(
                  "h-2 w-2",
                  liveMode ? "fill-current" : "fill-muted-foreground text-muted-foreground"
                )}
              />
              {liveMode ? "Live" : "Paused"}
            </button>
          </div>
        </div>

        {/* Filter bar */}
        <div className="border-b px-3 py-2 flex items-center gap-2 shrink-0">
          {kindFilter !== "email" && (
            <Select value={methodFilter} onValueChange={onMethodFilterChange}>
              <SelectTrigger
                aria-label="Method"
                className="h-auto w-auto shrink-0 gap-1.5 text-xs font-bold rounded-md border border-border bg-background px-2 py-1 max-md:py-2 cursor-pointer focus:ring-offset-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {METHODS.map((m) => (
                  <SelectItem key={m} value={m} className="text-xs font-bold">
                    {METHOD_LABELS[m]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="ui-control flex-1 flex items-center gap-1 rounded-md border px-2 py-1 bg-background focus-within:ring-2 focus-within:ring-ring">
            <Search className="h-3 w-3 text-muted-foreground shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              aria-label="Search requests"
              placeholder={onKindFilterChange ? "Search" : "Search..."}
              className="flex-1 text-xs bg-transparent outline-none placeholder:text-muted-foreground font-mono min-w-0"
            />
            {searchQuery && (
              <button
                onClick={() => onSearchQueryChange("")}
                aria-label="Clear search"
                className="text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>

        {/* New requests banner */}
        {/* Screen readers hear the count change as requests arrive. */}
        <p role="status" aria-live="polite" className="sr-only">
          {!showCount
            ? null
            : totalCountLowerBound
              ? `${displayCount} or more ${itemNoun}`
              : `${displayCount} ${displayCount === 1 ? itemNoun.slice(0, -1) : itemNoun}`}
        </p>
        {!liveMode && (newCount ?? 0) > 0 && onJumpToNew && (
          <button
            onClick={onJumpToNew}
            className="bg-primary text-primary-foreground text-xs font-bold text-center py-1.5 cursor-pointer hover:bg-primary/90 transition-colors shrink-0"
          >
            {newCount ?? 0} new request{newCount !== 1 ? "s" : ""}
          </button>
        )}

        {/* Compare hint */}
        {compareId && (
          <div className="bg-amber-100 dark:bg-amber-900/30 text-xs font-bold text-center py-1 shrink-0 border-b">
            Shift-click another request to compare
          </div>
        )}

        {/* Request rows. Positioned so this scroller, not the frame, holds each
        row's sr-only answer label, and the label scrolls with its row. */}
        <div className="relative flex-1 overflow-y-auto">
          {searchLoading ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground font-bold flex items-center justify-center gap-2">
              <Loader2 className="h-3 w-3 animate-spin" />
              Searching...
            </div>
          ) : viewMode === "timeline" && timelineSlot && !searchError ? (
            <>
              {timelineSlot}
              {/* The timeline pages like the list, so older matches stay reachable. */}
              {loadMore}
              {searchOlderRow}
            </>
          ) : pinned.length === 0 &&
            unpinned.length === 0 &&
            talksEmail &&
            emailAddress &&
            kindFilter !== "http" &&
            !searchQuery &&
            methodFilter === "ALL" &&
            !hasMore &&
            !searchError ? (
            // Nothing filtered away: no email has arrived yet.
            <NoEmailsYet address={emailAddress} />
          ) : pinned.length === 0 && unpinned.length === 0 ? (
            <>
              <div className="px-3 py-6 text-center text-xs text-muted-foreground font-bold">
                {searchError === "busy"
                  ? SEARCH_BUSY_MESSAGE
                  : searchError
                    ? "Search unavailable"
                    : hasMore
                      ? `None in the newest ${itemNoun}`
                      : searchOlder
                        ? "No matches so far"
                        : searchQuery
                          ? // The detail pane explains an empty search and offers to clear it.
                            "0 results"
                          : `No matching ${itemNoun}`}
                {searchError && onRetrySearch && (
                  <div className="mt-3 flex justify-center">
                    <Button
                      variant="surface"
                      className="py-1.5! px-4! text-xs font-normal"
                      onClick={onRetrySearch}
                    >
                      Search again
                    </Button>
                  </div>
                )}
              </div>
              {/* A filter can match nothing loaded so far and still match older pages. */}
              {loadMore}
              {searchOlderRow}
            </>
          ) : (
            <>
              <ContextMenuTrigger
                ref={listboxRef}
                role="listbox"
                aria-label={kindFilter === "email" ? "Emails" : "Requests"}
              >
                {pinned.length > 0 ? (
                  <>
                    <div role="group" aria-label="Pinned">
                      <div
                        aria-hidden="true"
                        className="px-3 py-1 text-xs font-bold text-muted-foreground bg-muted/50 border-b border-foreground/10 flex items-center gap-1"
                      >
                        <Star className="h-2.5 w-2.5 fill-current" />
                        Pinned
                      </div>
                      {pinned.map((request) => renderRow(request))}
                    </div>
                    {unpinned.length > 0 && (
                      <div role="group" aria-label={`All ${itemNoun}`}>
                        <div
                          aria-hidden="true"
                          className="px-3 py-1 text-xs font-bold text-muted-foreground bg-muted/50 border-b border-foreground/10 border-t border-t-foreground/10"
                        >
                          All {itemNoun}
                        </div>
                        {unpinned.map((request) => renderRow(request))}
                      </div>
                    )}
                  </>
                ) : (
                  unpinned.map((request) => renderRow(request))
                )}
              </ContextMenuTrigger>

              {loadMore}
              {searchOlderRow}
            </>
          )}
        </div>

        <ContextMenuContent>
          {ctxId && onTogglePin && (
            <ContextMenuItem className="border-b" onClick={() => onTogglePin(ctxId)}>
              <Star className={cn("h-3 w-3", pinnedIds?.has(ctxId) && "fill-current")} />
              {pinnedIds?.has(ctxId) ? "Unpin" : "Pin"}
            </ContextMenuItem>
          )}
          {ctxId && onCompareSelect && (
            <ContextMenuItem className="border-b" onClick={() => onCompareSelect(ctxId)}>
              <GitCompareArrows className="h-3 w-3" />
              Compare
            </ContextMenuItem>
          )}
          {ctxId && (
            <ContextMenuItem className="border-b" onClick={() => void copyToClipboard(ctxId)}>
              <Clipboard className="h-3 w-3" />
              Copy ID
            </ContextMenuItem>
          )}
          <ContextMenuItem onClick={toggleTimestampMode}>
            <Clock className="h-3 w-3" />
            {relativeTime ? "Show clock times" : "Show relative times"}
          </ContextMenuItem>
        </ContextMenuContent>
      </div>
    </ContextMenu>
  );

  function renderRow(request: AnyRequestSummary) {
    const id = getItemId(request);
    const ctLabel = getContentTypeLabel(request.contentType);
    const isPinned = pinnedIds?.has(id);
    const hasNote = noteIds?.has(id);
    const isComparing = compareId === id;
    if (isEmailItem(request)) return renderEmailRow(request, id, isPinned, hasNote, isComparing);
    return (
      <div key={id} {...rowProps(id, isComparing)}>
        {/* Top line: method + path + icons + timestamp */}
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "px-1.5 py-0.5 text-xs font-mono font-bold rounded-sm border shrink-0 min-w-15 text-center border-transparent",
              getMethodColor(request.method)
            )}
          >
            {request.method}
          </span>
          {request.detectedProvider && <ProviderBadge provider={request.detectedProvider} />}
          {request.signatureVerified != null && (
            <SignatureVerificationBadge
              signatureVerified={request.signatureVerified}
              signatureError={request.signatureError}
              signingProvider={request.signingProvider}
            />
          )}
          <span className="text-xs font-mono flex-1 min-w-0 flex">
            <span className="truncate shrink-0 max-w-full">{request.path}</span>
            {queryById?.get(id) && (
              <span className="truncate min-w-0 text-muted-foreground">{queryById.get(id)}</span>
            )}
          </span>
          {isPinned && <Star className="h-2.5 w-2.5 text-amber-500 fill-amber-500 shrink-0" />}
          {hasNote && <StickyNote className="h-2.5 w-2.5 text-muted-foreground shrink-0" />}
          <span className="text-xs text-muted-foreground font-mono shrink-0">
            {renderTimestamp(request.receivedAt)}
          </span>
        </div>
        {/* Bottom line: ID + content type + size */}
        <div className="flex items-center gap-2 mt-0.5 ml-[calc(3.75rem+0.5rem)]">
          <span className="text-xs text-muted-foreground font-mono">#{id.slice(-6)}</span>
          {ctLabel && (
            <>
              <span className="text-xs text-muted-foreground">&middot;</span>
              <span className="text-xs text-muted-foreground font-mono">{ctLabel}</span>
            </>
          )}
          {request.detectedEvent && (
            <>
              <span className="text-xs text-muted-foreground">&middot;</span>
              <span className="text-xs text-muted-foreground font-mono truncate">
                {request.detectedEvent}
              </span>
            </>
          )}
          {request.size > 0 && (
            <>
              <span className="text-xs text-muted-foreground">&middot;</span>
              <span className="text-xs text-muted-foreground font-mono shrink-0 whitespace-nowrap">
                {formatBytes(request.size)}
              </span>
            </>
          )}
          {request.responseStatus != null && (
            <>
              <span className="text-xs text-muted-foreground" aria-hidden>
                &middot;
              </span>
              <ResponseAnswerCompact
                request={request}
                className="text-xs text-muted-foreground font-mono"
              />
            </>
          )}
        </div>
      </div>
    );
  }

  /** Emails lead with what a person wrote: the subject, then who sent it. */
  function renderEmailRow(
    request: AnyRequestSummary,
    id: string,
    isPinned: boolean | undefined,
    hasNote: boolean | undefined,
    isComparing: boolean
  ) {
    const email = request.email;
    const sender = email?.from?.name || email?.from?.address || null;
    const parse = parseStatus(id, request.receivedAt);
    return (
      <div key={id} {...rowProps(id, isComparing)}>
        <div className="flex items-center gap-2">
          {/* A list of only emails needs no badge saying so on every row. */}
          {!onlyEmail && (
            <span
              className={cn(
                "px-1.5 py-0.5 text-xs font-mono font-bold rounded-sm border shrink-0 min-w-15 text-center border-transparent",
                getMethodColor("EMAIL")
              )}
            >
              EMAIL
            </span>
          )}
          <span
            className={cn(
              "text-[13px] truncate flex-1",
              !email?.subject && "text-muted-foreground"
            )}
          >
            {email?.subject || "(no subject)"}
          </span>
          {isPinned && <Star className="h-2.5 w-2.5 text-amber-500 fill-amber-500 shrink-0" />}
          {hasNote && <StickyNote className="h-2.5 w-2.5 text-muted-foreground shrink-0" />}
          <span className="text-xs text-muted-foreground font-mono shrink-0">
            {renderTimestamp(request.receivedAt)}
          </span>
        </div>
        <div
          className={cn(
            "flex items-center gap-2 mt-0.5 min-w-0",
            !onlyEmail && "ml-[calc(3.75rem+0.5rem)]"
          )}
        >
          {sender && <span className="text-xs text-muted-foreground truncate">{sender}</span>}
          {email?.tag && (
            <span className="text-xs font-mono font-semibold text-kind-email truncate max-w-[40%]">
              +{email.tag}
            </span>
          )}
          {(email?.attachmentCount ?? 0) > 0 && (
            <span className="text-xs text-muted-foreground font-mono flex items-center gap-0.5 shrink-0">
              <Paperclip className="h-2.5 w-2.5" />
              {email!.attachmentCount}
            </span>
          )}
          {request.size > 0 && (
            <span className="text-xs text-muted-foreground font-mono shrink-0">
              {formatBytes(request.size)}
            </span>
          )}
          <span className="text-xs text-muted-foreground font-mono shrink-0">#{id.slice(-6)}</span>
          {parse && (
            <span
              className={cn(
                "text-xs truncate min-w-0",
                parse.kind === "read" ? "text-primary" : "text-muted-foreground"
              )}
            >
              &middot;{" "}
              {parse.kind === "read"
                ? parse.layout
                : parse.kind === "none"
                  ? "no layout"
                  : "reading..."}
            </span>
          )}
        </div>
      </div>
    );
  }

  /** How the layouts read an email, for its row: null when there is nothing to say. */
  function parseStatus(
    id: string,
    receivedAt: number
  ): { kind: "read"; layout: string } | { kind: "none" } | { kind: "pending" } | null {
    const parsed = parsedById?.get(id);
    if (parsed?.status === "matched")
      return { kind: "read", layout: parsed.layout?.name ?? "layout" };
    if (!layoutsActive || parsed === undefined) return null;
    if (
      parsed === null &&
      parseNow !== undefined &&
      parseNow - receivedAt < PARSE_FRESH_MS &&
      (parseSince === null || receivedAt >= parseSince)
    ) {
      return { kind: "pending" };
    }
    return { kind: "none" };
  }
}

/** How far a search read, as a time a screen reader and a script can read too. */
function SearchedUntil({ timestamp }: { timestamp: number }) {
  return (
    <time dateTime={new Date(timestamp).toISOString()} className="font-mono text-foreground">
      {formatSearchedUntil(timestamp)}
    </time>
  );
}

/** The list's empty state while an endpoint has no email: where to send some. */
function NoEmailsYet({ address }: { address: string }) {
  const { copy: copyText, isCopied } = useCopyWithFeedback();
  const copied = isCopied();
  const copy = () => void copyText(address);
  return (
    <div className="px-4 py-8 text-center space-y-3">
      <p className="text-sm font-semibold">No emails yet.</p>
      <div className="inline-flex max-w-full items-center gap-1 rounded-md border bg-background pl-2.5 pr-1 py-1">
        <span className="font-mono text-xs truncate">{address}</span>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="Copy email address"
          className="shrink-0 p-1 rounded-sm text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer transition-colors"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground max-w-[32ch] mx-auto">
        Forward a mailbox here or give this address to the sender.
      </p>
    </div>
  );
}
