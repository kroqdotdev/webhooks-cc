/**
 * IP addresses and ranges for network blocks, without Node's `net`, so the
 * operations page can check an address against a range in the browser with
 * the same code the server matches with.
 *
 * An IPv4-mapped IPv6 address (::ffff:192.0.2.1) is read as its IPv4
 * address, on both sides, so a block written either way matches a client
 * seen either way.
 */

export interface Network {
  family: 4 | 6;
  /** The network's first address, host bits cleared. */
  base: bigint;
  prefix: number;
}

const V4_BITS = 32;
const V6_BITS = 128;

function parseV4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = BigInt(0);
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    // Leading zeros read as octal in some tools; refuse them rather than guess.
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << BigInt(8)) | BigInt(n);
  }
  return value;
}

function parseV6(text: string): bigint | null {
  if (text.length === 0 || text.length > 45) return null;
  let head = text;
  let tailV4: bigint | null = null;
  // An IPv4 tail (::ffff:192.0.2.1, 64:ff9b::192.0.2.1) is two groups.
  const lastColon = text.lastIndexOf(":");
  if (text.includes(".")) {
    tailV4 = parseV4(text.slice(lastColon + 1));
    if (tailV4 === null) return null;
    head = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const left = groupsOf(halves[0]);
  const right = halves.length === 2 ? groupsOf(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  let value = BigInt(0);
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    value = (value << BigInt(16)) | BigInt(parseInt(group, 16));
  }
  if (tailV4 !== null) value = (value & ~BigInt(0xffffffff)) | tailV4;
  return value;
}

const MAPPED_PREFIX = BigInt(0xffff) << BigInt(32);

/** An address as a /32 or /128, or null when it is not one. Zone ids are dropped. */
export function parseAddress(text: string): Network | null {
  const trimmed = text
    .trim()
    .replace(/^\[|\]$/g, "")
    .split("%")[0];
  if (trimmed.includes(":")) {
    const value = parseV6(trimmed);
    if (value === null) return null;
    if (value >> BigInt(32) === MAPPED_PREFIX >> BigInt(32)) {
      return { family: 4, base: value & BigInt(0xffffffff), prefix: V4_BITS };
    }
    return { family: 6, base: value, prefix: V6_BITS };
  }
  const value = parseV4(trimmed);
  return value === null ? null : { family: 4, base: value, prefix: V4_BITS };
}

function bitsOf(family: 4 | 6): number {
  return family === 4 ? V4_BITS : V6_BITS;
}

function mask(family: 4 | 6, prefix: number): bigint {
  const bits = bitsOf(family);
  const all = (BigInt(1) << BigInt(bits)) - BigInt(1);
  return prefix === 0 ? BigInt(0) : (all >> BigInt(bits - prefix)) << BigInt(bits - prefix);
}

export type NetworkProblem = "invalid" | "too_wide";

/** The widest range a block may name: an IPv4 /8 or an IPv6 /16 (the migration's check). */
export const WIDEST_PREFIX = { 4: 8, 6: 16 } as const;

/**
 * An address or a range ("192.0.2.7", "192.0.2.0/24", "2001:db8::/32"),
 * host bits cleared: "192.0.2.7/24" reads as 192.0.2.0/24. An IPv4-mapped
 * IPv6 range reads as the IPv4 range it maps.
 */
export function parseNetwork(text: string): Network | { problem: NetworkProblem } {
  const trimmed = text.trim();
  const slash = trimmed.indexOf("/");
  const address = parseAddress(slash === -1 ? trimmed : trimmed.slice(0, slash));
  if (!address) return { problem: "invalid" };
  if (slash === -1) return address;
  const prefixText = trimmed.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return { problem: "invalid" };
  let prefix = Number(prefixText);
  // A mapped address was written as IPv6: its prefix counts the 96 bits before it.
  if (address.family === 4 && trimmed.slice(0, slash).includes(":")) {
    if (prefix < 96) return { problem: "too_wide" };
    prefix -= 96;
  }
  if (prefix > bitsOf(address.family)) return { problem: "invalid" };
  if (prefix < WIDEST_PREFIX[address.family]) return { problem: "too_wide" };
  return { family: address.family, base: address.base & mask(address.family, prefix), prefix };
}

/** Whether `address` lies inside `network`. */
export function networkContains(network: Network, address: Network): boolean {
  if (network.family !== address.family) return false;
  return (address.base & mask(network.family, network.prefix)) === network.base;
}

function formatV6(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(Number((value >> BigInt(i * 16)) & BigInt(0xffff)));
  }
  // The longest run of two or more zero groups becomes "::" (RFC 5952).
  let bestStart = -1;
  let bestLength = 1;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(":");
  const left = hex.slice(0, bestStart).join(":");
  const right = hex.slice(bestStart + bestLength).join(":");
  return `${left}::${right}`;
}

/** The address part alone, in its usual written form. */
export function formatAddress(network: Network): string {
  if (network.family === 6) return formatV6(network.base);
  const v = network.base;
  return [24, 16, 8, 0].map((shift) => Number((v >> BigInt(shift)) & BigInt(255))).join(".");
}

/** "192.0.2.0/24", "2001:db8::/32"; a single address keeps its /32 or /128, as Postgres writes it. */
export function formatNetwork(network: Network): string {
  return `${formatAddress(network)}/${network.prefix}`;
}

/** For people: a single address without its prefix, a range with it. */
export function describeNetwork(network: Network): string {
  return network.prefix === bitsOf(network.family)
    ? formatAddress(network)
    : formatNetwork(network);
}

/** How many addresses the range holds, in words ("1 address", "256 addresses", "65,536 /64 networks"). */
export function networkSize(network: Network): string {
  const hostBits = bitsOf(network.family) - network.prefix;
  if (hostBits === 0) return "1 address";
  if (hostBits <= 32) {
    return `${(2 ** hostBits).toLocaleString("en-US")} addresses`;
  }
  // IPv6 sizes are only meaningful as prefixes.
  const subnets = network.prefix <= 64 ? 2 ** Math.min(64 - network.prefix, 52) : 0;
  return subnets >= 1
    ? `${subnets.toLocaleString("en-US")} /64 ${subnets === 1 ? "network" : "networks"}`
    : `2^${hostBits} addresses`;
}
