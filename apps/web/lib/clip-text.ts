/**
 * The first `max` UTF-16 units of `text`, one fewer when that would split a
 * surrogate pair: half an emoji is not valid text, so Postgres and other APIs
 * refuse it and encodeURIComponent throws on it.
 */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
