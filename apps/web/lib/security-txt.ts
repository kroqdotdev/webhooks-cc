import { webhooksOrigin } from "@/lib/site";

/** How long ahead Expires points (RFC 9116 asks for less than a year). */
const VALID_DAYS = 180;

/**
 * The body of /.well-known/security.txt (RFC 9116) at a given time: where to
 * report security issues and abuse. Every shared preview's own security.txt
 * redirects here (apps/edge-rs). The report form is always a contact: it
 * takes reports about capture endpoints and the addresses they receive mail
 * at, and about previews while sharing is on.
 */
export function securityTxt(now = Date.now(), origin = webhooksOrigin()): string {
  const expires = new Date(now + VALID_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return [
    "Contact: mailto:support@webhooks.cc",
    `Contact: ${origin}/report`,
    `Expires: ${expires}`,
    "Preferred-Languages: en, da",
    `Canonical: ${origin}/.well-known/security.txt`,
    "",
  ].join("\n");
}
