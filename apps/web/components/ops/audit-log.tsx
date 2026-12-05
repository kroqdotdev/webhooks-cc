"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import type { AuditPage, AuditRowView } from "@/lib/ops/audit-log";
import { apiFetch, shortDateTime } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

type FirstPage = AuditPage & {
  staff?: { id: string; label: string }[];
  actions?: { action: string; label: string }[];
};

const ALL = "all";
const FILTER_KEYS = ["staff", "action", "account", "from", "to"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
type Filters = Record<FilterKey, string>;

function filtersFrom(params: URLSearchParams): Filters {
  return {
    staff: params.get("staff") ?? "",
    action: params.get("action") ?? "",
    account: params.get("account") ?? "",
    from: params.get("from") ?? "",
    to: params.get("to") ?? "",
  };
}

function query(filters: Filters, cursor?: string | null): string {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) if (filters[key]) params.set(key, filters[key]);
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

/**
 * Every staff action (`ops.*` audit events), newest first, filtered by the
 * address so a filtered view can be linked. Paged by a cursor.
 */
export function OpsAuditLog() {
  const { token } = useOps();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const applied = filtersFrom(new URLSearchParams(searchParams.toString()));
  const appliedKey = query(applied);
  const [draft, setDraft] = useState<Filters>(applied);
  const [rows, setRows] = useState<AuditRowView[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [unknownAccount, setUnknownAccount] = useState(false);
  const [accountsCapped, setAccountsCapped] = useState(false);
  const [accountsTooBroad, setAccountsTooBroad] = useState(false);
  const [staff, setStaff] = useState<{ id: string; label: string }[]>([]);
  const [actions, setActions] = useState<{ action: string; label: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const loads = useRef(0);

  useEffect(() => {
    setDraft(filtersFrom(new URLSearchParams(appliedKey)));
  }, [appliedKey]);

  const loadFirst = useCallback(async () => {
    const mine = ++loads.current;
    setRows(null);
    setError(null);
    try {
      const page = await apiFetch<FirstPage>(token, `/api/ops/audit?${appliedKey}`);
      if (mine !== loads.current) return;
      setRows(page.rows);
      setNext(page.next);
      setUnknownAccount(page.unknownAccount === true);
      setAccountsCapped(page.accountsCapped === true);
      setAccountsTooBroad(page.accountsTooBroad === true);
      if (page.staff) setStaff(page.staff);
      if (page.actions) setActions(page.actions);
    } catch (loadError) {
      if (mine !== loads.current) return;
      setError(
        loadError instanceof Error ? loadError.message : "The audit log could not be loaded."
      );
    }
  }, [token, appliedKey]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  const loadMore = async () => {
    if (!next) return;
    const mine = loads.current;
    setMore(true);
    try {
      const page = await apiFetch<AuditPage>(
        token,
        `/api/ops/audit?${query(filtersFrom(new URLSearchParams(appliedKey)), next)}`
      );
      if (mine !== loads.current) return;
      setRows((current) => [...(current ?? []), ...page.rows]);
      setNext(page.next);
      setError(null);
    } catch (loadError) {
      if (mine !== loads.current) return;
      setError(loadError instanceof Error ? loadError.message : "More rows could not be loaded.");
    } finally {
      setMore(false);
    }
  };

  const apply = (filters: Filters) => {
    const search = query(filters);
    router.replace(search ? `${pathname}?${search}` : pathname, { scroll: false });
  };

  const filtered = FILTER_KEYS.some((key) => applied[key]);
  const staffValue = draft.staff || ALL;
  const actionValue = draft.action || ALL;

  return (
    <div className="max-w-6xl space-y-4 p-6 lg:p-8">
      <div className="space-y-2">
        <h1 className="text-lg font-semibold">Staff audit log</h1>
        <p className="max-w-[70ch] text-sm text-muted-foreground">
          Everything staff did from the operations center, newest first. Kept a year, like every
          audit event. Times are your browser&rsquo;s; date filters are UTC days.
        </p>
      </div>
      <form
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[repeat(5,minmax(0,1fr))_auto] lg:items-start"
        onSubmit={(event) => {
          event.preventDefault();
          apply(draft);
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="audit-staff">Staff member</Label>
          <Select
            value={staffValue}
            onValueChange={(value) => {
              const filters = { ...draft, staff: value === ALL || !value ? "" : String(value) };
              setDraft(filters);
              apply(filters);
            }}
          >
            <SelectTrigger id="audit-staff" field className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Anyone</SelectItem>
              {staff.map((member) => (
                <SelectItem key={member.id} value={member.id}>
                  {member.label}
                </SelectItem>
              ))}
              {draft.staff && !staff.some((member) => member.id === draft.staff) && (
                <SelectItem value={draft.staff}>{draft.staff}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-action">Action</Label>
          <Select
            value={actionValue}
            onValueChange={(value) => {
              const filters = { ...draft, action: value === ALL || !value ? "" : String(value) };
              setDraft(filters);
              apply(filters);
            }}
          >
            <SelectTrigger id="audit-action" field className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Any action</SelectItem>
              {actions.map((option) => (
                <SelectItem key={option.action} value={option.action}>
                  {option.label}
                </SelectItem>
              ))}
              {draft.action && !actions.some((option) => option.action === draft.action) && (
                <SelectItem value={draft.action}>{draft.action}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-account">Account</Label>
          <Input
            id="audit-account"
            field
            value={draft.account}
            onChange={(event) => setDraft({ ...draft, account: event.target.value })}
            placeholder="Email or account id"
            autoComplete="off"
            spellCheck={false}
            className="ph-no-capture"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-from">From</Label>
          <Input
            id="audit-from"
            field
            type="date"
            value={draft.from}
            max={draft.to || undefined}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-to">To</Label>
          <Input
            id="audit-to"
            field
            type="date"
            value={draft.to}
            min={draft.from || undefined}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
        </div>
        {/* Level with the fields under their labels (a Select leaves a hidden input below it). */}
        <div className="flex gap-2 lg:mt-[1.625rem]">
          <Button type="submit">Filter</Button>
          {filtered && (
            <Button
              type="button"
              variant="outline"
              onClick={() => apply({ staff: "", action: "", account: "", from: "", to: "" })}
            >
              Clear
            </Button>
          )}
        </div>
      </form>
      <div role="alert">
        {error && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-destructive-ink">{error}</p>
            <Button size="sm" variant="outline" onClick={() => void loadFirst()}>
              Try again
            </Button>
          </div>
        )}
      </div>
      {rows !== null && accountsCapped && (
        // ACCOUNT_LIMIT in lib/ops/audit-log.ts, which is server-only.
        <p className="text-xs text-muted-foreground">
          More accounts match that email than are searched: only the first 100 accounts&rsquo;
          events are shown. Filter by an account id to see one.
        </p>
      )}
      {rows === null ? (
        error ? null : (
          <div role="status" aria-label="Loading" className="space-y-2">
            <Skeleton className="h-9 w-full rounded-md" />
            <Skeleton className="h-64 w-full rounded-md" />
          </div>
        )
      ) : rows.length === 0 ? (
        <Card className="text-sm text-muted-foreground" render={<p />}>
          {unknownAccount
            ? "No account has that email or id."
            : accountsTooBroad
              ? "Too many addresses look like that one to search. Filter by an account id."
              : filtered
                ? "No staff action matches these filters."
                : "Staff have not done anything from the operations center yet."}
        </Card>
      ) : (
        <>
          <Card className="p-0! overflow-x-auto ph-no-capture">
            <table className="w-full min-w-[44rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    When
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Staff
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Action
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Account
                  </th>
                  <th scope="col" className="px-4 py-2 font-medium">
                    On
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <AuditRow key={row.id} row={row} />
                ))}
              </tbody>
            </table>
          </Card>
          <div className="flex items-center gap-3">
            {next ? (
              <Button variant="outline" size="sm" disabled={more} onClick={() => void loadMore()}>
                {more ? "Loading..." : "Load more"}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                {rows.length === 1 ? "1 action" : `${rows.length} actions`}, all shown.
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function AuditRow({ row }: { row: AuditRowView }) {
  return (
    <tr className="border-t align-top">
      <td className="px-4 py-2.5 whitespace-nowrap tabular-nums text-muted-foreground">
        <time dateTime={row.at}>{shortDateTime(row.at)}</time>
      </td>
      <td className="px-3 py-2.5 break-words">{row.staff.label}</td>
      <td className="px-3 py-2.5">
        <span className="font-medium">{row.label}</span>
        {row.outcome !== "ok" && (
          <span
            className={cn(
              "ml-2 text-xs",
              row.outcome === "error"
                ? "text-destructive-ink"
                : "text-amber-700 dark:text-amber-400"
            )}
          >
            {row.outcome === "error" ? "failed" : "refused"}
          </span>
        )}
        {row.detail && (
          <span className="block max-w-[48ch] text-xs text-muted-foreground">{row.detail}</span>
        )}
      </td>
      <td className="px-3 py-2.5 break-all">
        {row.account?.href ? (
          <Link href={row.account.href} className="text-primary hover:underline">
            {row.account.label}
          </Link>
        ) : row.account ? (
          <span className="text-muted-foreground">{row.account.label}</span>
        ) : (
          <span className="text-muted-foreground">None</span>
        )}
      </td>
      <td className="px-4 py-2.5 break-words">
        {row.target ? (
          row.target.href ? (
            <Link href={row.target.href} className="text-primary hover:underline">
              {row.target.label}
            </Link>
          ) : (
            row.target.label
          )
        ) : (
          <span className="text-muted-foreground">None</span>
        )}
      </td>
    </tr>
  );
}
