/** Up to two letters for a person without a picture. Apart from `Avatar`, which public pages do not need. */
export function initialsFor(name: string | null | undefined, email: string): string {
  const trimmed = name?.trim();
  if (trimmed) {
    const parts = trimmed.split(/\s+/);
    const letters = parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : parts[0][0];
    return letters.toUpperCase();
  }
  return (email[0] ?? "?").toUpperCase();
}
