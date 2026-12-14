/** OSPFv2 authentication (RFC 2328 Appendix D, ospfd/ospf_auth.c): simple and MD5, per area and per interface. */
import "../lib/commands/sonic-cli/features";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "../lib/labs";
import { ospfRuntime } from "../lib/protocols/ospf-daemon";
import { checkAuth, decodePacket, describeOspf, encodePacket } from "../lib/protocols/ospf-wire";
import { md5 } from "../lib/protocols/snmp-crypto";
import { resetAll } from "./helpers";
import { S, advance, byName } from "./control-helpers";
import { bash, klish } from "./nat-helpers";

const state = (sw: string, rid: string) => ospfRuntime(byName(sw))!.oifs.flatMap((o) => o.nbrs).find((n) => n.rid === rid)?.state;
const conf = (sw: string, ...lines: string[]) => klish(sw, "configure terminal", ...lines, "end");
/** S1–S2 is Ethernet 0 on both switches. */
const both = (...lines: string[]) => ["S1", "S2"].forEach((s) => conf(s, "interface Ethernet 0", ...lines));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetAll();
  S().loadFeatureLab("ospf");
  advance(11_000);
  expect(state("S1", "2.2.2.2")).toBe("Full");
});
afterEach(() => vi.useRealTimers());

describe("ip ospf authentication", () => {
  it("MD5 on one side only: the neighbour dies after the dead interval, and returns when the keys match", () => {
    conf("S1", "interface Ethernet 0", "ip ospf authentication message-digest", "ip ospf message-digest-key 1 md5 secret");
    advance(25_000);
    expect(state("S1", "2.2.2.2")).toBe("Full"); // the dead interval is 40 s
    advance(20_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined();
    expect(state("S1", "3.3.3.3")).toBe("Full"); // the other link is untouched
    expect(S().controlEvents.some((e) => /auth-type mismatch, local Null, rcvd Cryptographic, Router-ID 1\.1\.1\.1/.test(e.message))).toBe(true);
    // wrong key, then the right one
    conf("S2", "interface Ethernet 0", "ip ospf authentication message-digest", "ip ospf message-digest-key 1 md5 wrong");
    advance(25_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined();
    conf("S2", "interface Ethernet 0", "ip ospf message-digest-key 1 md5 secret");
    advance(25_000);
    expect(state("S1", "2.2.2.2")).toBe("Full");
    expect(bash("S1", "show ip ospf interface Ethernet0")).toContain("  Cryptographic authentication enabled\n  Algorithm:MD5");
  });

  it("a key id that the neighbour does not have is refused", () => {
    both("ip ospf authentication message-digest");
    conf("S1", "interface Ethernet 0", "ip ospf message-digest-key 1 md5 k");
    conf("S2", "interface Ethernet 0", "ip ospf message-digest-key 2 md5 k");
    advance(45_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined();
  });

  it("simple password for the area; `ip ospf authentication null` on an interface overrides it", () => {
    const area = (s: string) => conf(s, "router ospf", "area 0 authentication");
    area("S1");
    advance(45_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined();
    area("S2"); // both use an empty password now
    advance(25_000);
    expect(state("S1", "2.2.2.2")).toBe("Full");
    expect(bash("S1", "show ip ospf")).toContain("Area has simple password authentication");
    conf("S1", "interface Ethernet 0", "ip ospf authentication-key abc");
    advance(45_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined();
    both("ip ospf authentication null");
    advance(25_000);
    expect(state("S1", "2.2.2.2")).toBe("Full");
  });

  it("removal puts everything back; running config and CONFIG_DB follow", () => {
    both("ip ospf authentication message-digest", "ip ospf message-digest-key 7 md5 secret");
    conf("S1", "router ospf", "area 0.0.0.1 stub", "area 0.0.0.1 authentication message-digest");
    const rc = conf("S1", "do show running-configuration");
    expect(rc).toContain(" ip ospf authentication message-digest\n ip ospf message-digest-key 7 md5 secret");
    expect(rc).toContain(" area 0.0.0.1 authentication message-digest\n area 0.0.0.1 stub");
    expect(bash("S1", "sonic-db-cli CONFIG_DB hgetall 'OSPFV2_INTERFACE|Ethernet0|10.0.12.1'")).toMatch(/authentication-type.*MD5HMAC/);
    conf("S1", "router ospf", "no area 0.0.0.1 authentication");
    expect(conf("S1", "do show running-configuration")).toContain(" area 0.0.0.1 stub"); // still a stub area
    conf("S1", "interface Ethernet 0", "no ip ospf message-digest-key 7 md5", "no ip ospf authentication message-digest");
    expect(conf("S1", "do show running-configuration")).not.toMatch(/message-digest/);
    advance(45_000);
    expect(state("S1", "2.2.2.2")).toBeUndefined(); // S2 still authenticates
  });
});

describe("wire format", () => {
  it("MD5: no checksum, digest behind the packet over packet + zero-filled key (D.4.3)", () => {
    const auth = { type: "md5" as const, id: 7, key: "secret" };
    const p = encodePacket(1, "1.1.1.1", "0.0.0.0", [1, 2, 3, 4], auth, 1000);
    expect(p.length).toBe(24 + 4 + 16);
    expect([p[2], p[3]]).toEqual([0, 28]); // the digest is not in the length
    expect(p.slice(12, 24)).toEqual([0, 0, 0, 2, 0, 0, 7, 16, 0, 0, 3, 232]);
    const key = [..."secret"].map((c) => c.charCodeAt(0)).concat(Array(10).fill(0));
    expect(p.slice(28)).toEqual(md5([...p.slice(0, 28), ...key]));
    expect(decodePacket(p)?.body).toEqual([1, 2, 3, 4]);
    expect(checkAuth(p, auth)).toBe(1000);
    expect(checkAuth([...p.slice(0, 25), 9, ...p.slice(26)], auth)).toBe("md5 checksum mismatch");
    expect(describeOspf(p, true)).toContain("Authentication Type: MD5 (2)\n\tKey-ID: 7, Auth-Length: 16, Crypto Sequence Number: 0x000003e8");
  });

  it("simple: the password is readable on the wire", () => {
    const p = encodePacket(1, "1.1.1.1", "0.0.0.0", [], { type: "simple", key: "abc" });
    expect(p.slice(14, 24)).toEqual([0, 1, 97, 98, 99, 0, 0, 0, 0, 0]);
    expect(describeOspf(p, true)).toContain("Simple text password: abc");
  });
});
