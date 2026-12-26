/**
 * The fields of an application/x-www-form-urlencoded body; a repeated name
 * gives an array. A module of its own without imports, because
 * `@webhooks-cc/sdk/schema` uses it and must not pull in the client.
 */
export function formFields(body: string): Record<string, string | string[]> {
  // Without a prototype, whose members a field could be named like.
  const fields: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of new URLSearchParams(body)) {
    const existing = fields[key];
    if (existing === undefined) fields[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else fields[key] = [existing, value];
  }
  return { ...fields };
}
