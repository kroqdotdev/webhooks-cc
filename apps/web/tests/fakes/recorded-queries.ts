/** One query a test's fake admin client was asked: its table, operation and filters. */
export interface RecordedQuery {
  table: string;
  op: string | null;
  patch?: Record<string, unknown>;
  filters: Array<[string, string, unknown]>;
}

/**
 * For tests: a fake `from(table)` that records each query in `log.queries` and
 * answers with the next of `log.results`, or { data: null, error: null }.
 */
export function recordQuery(
  log: { queries: RecordedQuery[]; results: Array<{ data: unknown; error: unknown }> },
  table: string
) {
  const query: RecordedQuery = { table, op: null, filters: [] };
  log.queries.push(query);
  const chain: Record<string, unknown> = {};
  const filter = (kind: string) => (column: string, value: unknown) => {
    query.filters.push([kind, column, value]);
    return chain;
  };
  const settle = () => Promise.resolve(log.results.shift() ?? { data: null, error: null });
  Object.assign(chain, {
    select: () => {
      query.op ??= "select";
      return chain;
    },
    update: (patch: Record<string, unknown>) => {
      query.op = "update";
      query.patch = patch;
      return chain;
    },
    eq: filter("eq"),
    neq: filter("neq"),
    in: filter("in"),
    is: filter("is"),
    lte: filter("lte"),
    contains: filter("contains"),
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
