import { vi } from "vitest";

/** One query a test's fake admin client was asked: its table, operation, written row and filters. */
export interface RecordedQuery {
  table: string;
  op: string | null;
  payload?: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
}

/** What a query answers; what is left out is empty. */
export interface QueryResult {
  data?: unknown;
  error?: unknown;
  count?: number;
}

/**
 * For tests: a fake `from(table)` that records each query in `queries` and
 * settles it with what `answer` gives, else empty.
 */
export function recordQuery(
  queries: RecordedQuery[],
  answer: (query: RecordedQuery) => QueryResult | undefined,
  table: string
) {
  const query: RecordedQuery = { table, op: null, filters: [] };
  queries.push(query);
  const chain: Record<string, unknown> = {};
  const filter = (kind: string) => (column: string, value: unknown) => {
    query.filters.push([kind, column, value]);
    return chain;
  };
  const write = (op: string) => (payload?: Record<string, unknown>) => {
    query.op = op;
    query.payload = payload;
    return chain;
  };
  const settle = async () => ({ data: null, error: null, count: 0, ...answer(query) });
  for (const method of ["order", "limit", "not", "returns"]) chain[method] = () => chain;
  for (const kind of ["eq", "neq", "in", "is", "lte", "contains"]) chain[kind] = filter(kind);
  for (const op of ["insert", "update", "delete"]) chain[op] = write(op);
  Object.assign(chain, {
    select: () => {
      query.op ??= "select";
      return chain;
    },
    filter: (column: string, operator: string, value: unknown) =>
      filter("filter")(column, `${operator}.${String(value)}`),
    or: (expression: string) => filter("or")(expression, null),
    maybeSingle: settle,
    single: settle,
    then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
      settle().then(resolve, reject),
  });
  return chain;
}

/** What createFakeAdmin()'s clients were asked, in order; empty it before each test. */
export const recorded: RecordedQuery[] = [];

/**
 * A fake admin client whose answers are queued per `${table}:${operation}`
 * (`rpc:${name}` for a function) and taken in call order, so a function that
 * reads one table twice gets each answer in turn. Without one, a function
 * answers `rpcData`, an update `updated`, and the rest nothing.
 */
export function createFakeAdmin(
  responses: Record<string, QueryResult[]>,
  rpcData: unknown = null,
  updated: unknown = null
) {
  return {
    rpc: vi.fn(async (name: string, payload?: Record<string, unknown>): Promise<QueryResult> => {
      recorded.push({ table: `rpc:${name}`, op: "rpc", payload, filters: [] });
      return { data: rpcData, error: null, ...responses[`rpc:${name}`]?.shift() };
    }),
    from: (table: string) =>
      recordQuery(
        recorded,
        ({ op }) => ({
          data: op === "update" ? updated : null,
          ...responses[`${table}:${op}`]?.shift(),
        }),
        table
      ),
  };
}
