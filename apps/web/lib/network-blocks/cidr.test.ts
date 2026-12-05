import { describe, expect, it } from "vitest";
import {
  describeNetwork,
  formatNetwork,
  networkContains,
  networkSize,
  parseAddress,
  parseNetwork,
  type Network,
} from "./cidr";

function net(text: string): Network {
  const parsed = parseNetwork(text);
  if ("problem" in parsed) throw new Error(`${text}: ${parsed.problem}`);
  return parsed;
}

describe("parseNetwork", () => {
  it("reads addresses as /32 and /128", () => {
    expect(formatNetwork(net("192.0.2.7"))).toBe("192.0.2.7/32");
    expect(formatNetwork(net("2001:db8::1"))).toBe("2001:db8::1/128");
    expect(describeNetwork(net("192.0.2.7"))).toBe("192.0.2.7");
  });

  it("clears host bits from a range", () => {
    expect(formatNetwork(net("192.0.2.77/24"))).toBe("192.0.2.0/24");
    expect(formatNetwork(net("2001:db8:aaaa:bbbb::1/48"))).toBe("2001:db8:aaaa::/48");
  });

  it("reads IPv4-mapped IPv6 as IPv4, prefix included", () => {
    expect(formatNetwork(net("::ffff:192.0.2.7"))).toBe("192.0.2.7/32");
    expect(formatNetwork(net("::ffff:192.0.2.0/120"))).toBe("192.0.2.0/24");
    expect(parseNetwork("::ffff:192.0.2.0/90")).toEqual({ problem: "too_wide" });
  });

  it("refuses ranges wider than an IPv4 /8 or an IPv6 /16", () => {
    expect(parseNetwork("10.0.0.0/7")).toEqual({ problem: "too_wide" });
    expect(parseNetwork("0.0.0.0/0")).toEqual({ problem: "too_wide" });
    expect(parseNetwork("2001::/15")).toEqual({ problem: "too_wide" });
    expect(formatNetwork(net("10.0.0.0/8"))).toBe("10.0.0.0/8");
    expect(formatNetwork(net("2001::/16"))).toBe("2001::/16");
  });

  it("refuses what is not an address", () => {
    for (const text of [
      "",
      "192.0.2",
      "192.0.2.256",
      "192.0.2.07",
      "192.0.2.0/33",
      "192.0.2.0/",
      "192.0.2.0/-1",
      "2001:db8:::1",
      "2001:db8::1::2",
      "1:2:3:4:5:6:7:8:9",
      "example.com",
      "fe80::g",
    ]) {
      expect(parseNetwork(text), text).toEqual({ problem: "invalid" });
    }
  });

  it("writes IPv6 in its short form", () => {
    expect(describeNetwork(net("2001:0db8:0000:0000:0000:0000:0000:0001"))).toBe("2001:db8::1");
    expect(describeNetwork(net("2001:db8:0:1:0:0:0:1"))).toBe("2001:db8:0:1::1");
    expect(describeNetwork(net("::1"))).toBe("::1");
  });
});

describe("networkContains", () => {
  it("matches inside the range only, never across families", () => {
    const range = net("192.0.2.0/24");
    expect(networkContains(range, parseAddress("192.0.2.200")!)).toBe(true);
    expect(networkContains(range, parseAddress("192.0.3.1")!)).toBe(false);
    expect(networkContains(range, parseAddress("::ffff:192.0.2.9")!)).toBe(true);
    expect(networkContains(range, parseAddress("2001:db8::1")!)).toBe(false);
    const six = net("2001:db8::/32");
    expect(networkContains(six, parseAddress("[2001:db8:5::1]")!)).toBe(true);
    expect(networkContains(six, parseAddress("2001:db8::1%eth0")!)).toBe(true);
    expect(networkContains(six, net("2001:db8:1::/48"))).toBe(true);
  });
});

describe("networkSize", () => {
  it("says how big a range is", () => {
    expect(networkSize(net("192.0.2.7"))).toBe("1 address");
    expect(networkSize(net("192.0.2.0/24"))).toBe("256 addresses");
    expect(networkSize(net("2001:db8::/64"))).toBe("1 /64 network");
    expect(networkSize(net("2001:db8::/48"))).toBe("65,536 /64 networks");
    expect(networkSize(net("2001:db8::/120"))).toBe("256 addresses");
  });
});
