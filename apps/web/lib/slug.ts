/** An endpoint slug, by the receiver's rule (is_valid_slug): letters, digits, "-" and "_", 1 to 50. */
export function isValidSlug(slug: string): boolean {
  return /^[a-zA-Z0-9_-]{1,50}$/.test(slug);
}
