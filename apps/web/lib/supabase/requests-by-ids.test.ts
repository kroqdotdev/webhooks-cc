import { beforeEach, describe, expect, it, vi } from "vitest";

// Large requests come in pieces, and small ones, nearly all, with a single query.

type Parse = { status: string; result: { lineItems: object[] } };
type Row = { id: string; size: number; request_parses: Parse | null; parse: object | null };

let rows: Row[] = [];
/** The ids each query answered with, and whether it read the whole rows. */
let queries: { ids: string[]; whole: boolean }[] = [];

function requests() {
  let found = rows;
  let whole = false;
  const query = {
    select: (columns: string) => ((whole = columns.includes("body")), query),
    in: (_column: string, ids: string[]) => {
      found = found.filter((row) => ids.includes(row.id));
      return query;
    },
    lte: (column: "size", most: number) => {
      found = found.filter((row) => row[column] <= most);
      return query;
    },
    // Filters what is embedded, not the rows, as PostgREST does.
    is: (path: string) => {
      const [, most] = /^request_parses\.result->lineItems->(\d+)$/.exec(path)!;
      found = found.map((row) => {
        const many = (row.request_parses?.result.lineItems.length ?? 0) > Number(most);
        return many ? { ...row, request_parses: null } : row;
      });
      return query;
    },
    returns: async () => {
      queries.push({ ids: found.map((row) => row.id), whole });
      return { data: found, error: null, status: 200 };
    },
  };
  return query;
}

vi.mock("./admin", () => ({ createAdminClient: () => ({ from: requests }) }));

const { getRequestsByIds } = await import("./requests");

const KiB = 1024;
const row = (id: string, size: number, lineItems?: number): Row => ({
  id,
  size,
  request_parses:
    lineItems === undefined
      ? null
      : { status: "done", result: { lineItems: Array.from({ length: lineItems }, () => ({})) } },
  parse: lineItems === undefined ? null : { status: "done" },
});
const read = async (ids: string[]) =>
  (await getRequestsByIds(ids)).map((request) => request.id).sort();

beforeEach(() => {
  queries = [];
  rows = [
    row("a", 2 * KiB),
    row("b", 128 * KiB),
    row("large 1", 1024 * KiB),
    row("large 2", 1024 * KiB),
    row("parsed", 2 * KiB, 3),
    row("many items", 2 * KiB, 1000),
  ];
});

describe("requests by id", () => {
  it("reads small ones with one query", async () => {
    expect(await read(["a", "b", "parsed"])).toEqual(["a", "b", "parsed"]);
    expect(queries).toEqual([{ ids: ["a", "b", "parsed"], whole: true }]);
  });

  it("reads one alone with one query, whatever its size", async () => {
    expect(await read(["large 1"])).toEqual(["large 1"]);
    expect(queries).toEqual([{ ids: ["large 1"], whole: true }]);
  });

  it("asks for the size of the others only, and reads them in pieces", async () => {
    const ids = ["a", "large 1", "b", "large 2", "many items"];
    expect(await read(ids)).toEqual([...ids].sort());
    expect(queries[1]).toEqual({ ids: ["large 1", "large 2", "many items"], whole: false });
    // Of two whose rows can be 3 MiB each, one at a time.
    const pieces = queries.slice(2);
    expect(pieces.every((piece) => piece.whole)).toBe(true);
    expect(pieces.filter((piece) => piece.ids.some((id) => id.startsWith("large")))).toHaveLength(
      2
    );
  });

  it("leaves out one that is no longer stored", async () => {
    expect(await read(["a", "gone"])).toEqual(["a"]);
    expect(await read(["gone"])).toEqual([]);
    expect(await read([])).toEqual([]);
  });
});
