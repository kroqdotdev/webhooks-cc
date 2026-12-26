/**
 * Reads the body, stopping as soon as it passes `max` bytes, whatever the
 * Content-Length says (a chunked body has none). "unreadable" is a body that
 * broke off, as when its sender goes away.
 */
export async function readBodyUpTo(
  request: Request,
  max: number
): Promise<Uint8Array<ArrayBuffer> | "too_large" | "unreadable"> {
  if (Number(request.headers.get("content-length") ?? "0") > max) return "too_large";
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        // Not awaited: the rest is never needed, and the answer must not wait on it.
        void reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } catch {
    return "unreadable";
  }
  return new Uint8Array(Buffer.concat(chunks));
}
