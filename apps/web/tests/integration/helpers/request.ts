/** A request to one of our routes with a bearer token; a body is sent as JSON. */
export function bearerRequest(path: string, token: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init?.body) headers.set("Content-Type", "application/json");
  return new Request(`https://webhooks.cc${path}`, { ...init, headers });
}
