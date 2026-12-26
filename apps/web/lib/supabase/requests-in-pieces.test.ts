import { beforeEach, expect, it, vi } from "vitest";

type Row = { id: string; size: number; request_parses: { status: string } | null };

let rows: Row[] = [];
/** The ids each query that read whole rows answered with. */
let read: string[][] = [];

vi.mock("./admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: (columns: string) => ({
        in: (_column: string, ids: string[]) => ({
          returns: async () => {
            const data = rows.filter((row) => ids.includes(row.id));
            if (columns.includes("body")) read.push(data.map((row) => row.id));
            return { data, error: null, status: 200 };
          },
        }),
      }),
    }),
  }),
}));

const { getRequestsInPieces } = await import("./requests");

const row = (id: string, size: number, parsed = false): Row => ({
  id,
  size,
  request_parses: parsed ? { status: "done" } : null,
});

beforeEach(() => {
  read = [];
});

it("reads small requests together and large ones in pieces, each once", async () => {
  const small = Array.from({ length: 60 }, (_, i) => row(`small ${i}`, 2048));
  const large = [1, 2, 3].map((i) => row(`large ${i}`, 5_000_000));
  const parsed = Array.from({ length: 8 }, (_, i) => row(`parsed ${i}`, 2048, true));
  rows = [...small, ...large, ...parsed];
  const ids = [...rows.map((it) => it.id), "gone"];
  const given: string[] = [];
  for await (const piece of getRequestsInPieces(ids)) {
    given.push(...piece.ids);
    expect(piece.requests.map((request) => request.id)).toEqual(
      piece.ids.filter((id) => id !== "gone")
    );
  }
  expect(given).toEqual(ids);
  expect(read[0]).toHaveLength(50);
  // Of a large one's 3 MB and a parse's 1 MB, about 4 MB at a time.
  expect(Math.max(...read.map((it) => it.filter((id) => id.startsWith("large")).length))).toBe(1);
  expect(Math.max(...read.map((it) => it.filter((id) => id.startsWith("parsed")).length))).toBe(3);
});

it("reads nothing for no ids", async () => {
  for await (const piece of getRequestsInPieces([])) expect(piece).toBeUndefined();
  expect(read).toEqual([]);
});
