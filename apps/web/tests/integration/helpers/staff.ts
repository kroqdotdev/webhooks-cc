/**
 * What `@/lib/staff` is mocked with where a suite is not about signing in to
 * the operations center: the routes admit the user id in x-test-staff. Import
 * it inside vi.mock's factory, and nothing here that imports `@/lib/staff`.
 */
export async function admitTestStaff(importOriginal: <T>() => Promise<T>) {
  return {
    ...(await importOriginal<typeof import("@/lib/staff")>()),
    authenticateStaffRequest: async (request: Request) => {
      const id = request.headers.get("x-test-staff");
      return id
        ? { success: true, userId: id }
        : { success: false, response: Response.json({ error: "Not found" }, { status: 404 }) };
    },
  };
}

export type OpsHandler = (
  r: Request,
  c: { params: Promise<Record<string, string>> }
) => Promise<Response>;

export interface OpsCall {
  body?: unknown;
  params?: Record<string, string>;
  /** The route's address; only its query matters to the handler. */
  url?: string;
  query?: string;
  /** Who asks; null is someone who is not staff. */
  staff?: string | null;
  /** Where the request comes from. */
  ip?: string;
}

/** Calls a route of the operations center. */
export async function callOps(handler: OpsHandler, method: string, opts: OpsCall) {
  const res = await handler(
    new Request(`${opts.url ?? "http://localhost/api/ops/x"}${opts.query ?? ""}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.ip ? { "cf-connecting-ip": opts.ip } : {}),
        ...(opts.staff ? { "x-test-staff": opts.staff } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) }
  );
  // The answers are read field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
