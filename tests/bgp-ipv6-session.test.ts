/** BGP sessions over IPv6, `remote-as internal|external` and `clear bgp ...`. */
import "../lib/commands/sonic-cli/features";
import fs from "node:fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { registerLab } from "../lib/labs";
import { routedTriangle } from "../lib/labs/topologies";
import { resetAll } from "./helpers";
import { S, advance, byName } from "./control-helpers";
import { bash, klish } from "./nat-helpers";
import { peekBgpRuntime } from "../lib/protocols/bgp-daemon";
import { decodeMessages } from "../lib/protocols/bgp-wire";
import { ip6Payload, pseudoChecksum6 } from "../lib/protocols/ipv6";
import { setGrammar } from "../lib/sonic/grammar";

const A = "2001:db8:13::1";
const B = "2001:db8:13::2";
const peer = (d: string, ip: string) => peekBgpRuntime(byName(d))!.peers[ip];
const lines = (as: number, rid: string, nb: string, ras: string, n4: string, n6: string) => [
  "configure terminal", `router bgp ${as}`, `router-id ${rid}`, `neighbor ${nb}`, `remote-as ${ras}`,
  "address-family ipv6 unicast", "activate", "exit", "exit",
  "address-family ipv4 unicast", `network ${n4}`, "exit",
  "address-family ipv6 unicast", `network ${n6}`, "end",
];

registerLab("test-bgp-over6", (api) => {
  const t = routedTriangle(api);
  const ip6 = (n: number, a: string) => [`interface Ethernet ${n}`, `ipv6 address ${a}`, "exit"];
  api.runCliScript(t.s1, ["configure terminal", ...ip6(1, `${A}/64`), ...ip6(2, "2001:db8:1::1/64"), "end"]);
  api.runCliScript(t.s3, ["configure terminal", ...ip6(0, `${B}/64`), ...ip6(2, "2001:db8:3::1/64"), "end"]);
  api.finish("test bgp over ipv6", t.s1);
});

beforeEach(() => {
  setGrammar(JSON.parse(fs.readFileSync("data/sonic-cli-grammar.json", "utf8")));
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetAll();
  S().loadFeatureLab("test-bgp-over6");
  advance(1000);
});
afterEach(() => vi.useRealTimers());

const up = (ras1 = "65003", ras3 = "65001") => {
  // upper case / long form: one peer, whatever the spelling
  klish("S1", ...lines(65001, "1.1.1.1", "2001:DB8:13:0::2", ras1, "192.168.1.0/24", "2001:db8:1::/64"));
  klish("S3", ...lines(65003, "3.3.3.3", A, ras3, "192.168.3.0/24", "2001:db8:3::/64"));
  advance(60_000);
};

describe("BGP over an IPv6 session", () => {
  it("comes up with TCP/179 in real IPv6 packets and carries IPv4 and IPv6 routes", () => {
    const start = S().captures.length;
    up();
    expect(peer("S1", B).state).toBe("Established");
    expect(peer("S3", A).state).toBe("Established");
    const seg = S().captures.slice(start).map((c) => c.frame).find((f) => f.ipv6?.srcIp === A && f.ipv6.nextHeader === "TCP" && ip6Payload(f)!.length > 20)!;
    const tcp = ip6Payload(seg)!;
    expect(pseudoChecksum6(A, B, 6, tcp)).toBe(0);
    expect(decodeMessages(Uint8Array.from(tcp.slice((tcp[12] >> 4) * 4)), true)[0].type).toBe(1);

    const r6 = byName("S1").routingTable6.find((r) => r.type === "bgp" && r.destination === "2001:db8:3::")!;
    expect(r6.prefix).toBe(64);
    // IPv4 prefixes: next hop = the IPv4 address of the same link
    const r4 = byName("S1").routingTable.find((r) => r.type === "bgp" && r.destination === "192.168.3.0")!;
    expect(r4.nextHop).toBe("10.0.13.2");
    expect(bash("S1", "ping -c 1 192.168.3.1")).toContain("1 received");
    expect(klish("S1", "show running-configuration bgp")).toContain(`neighbor ${B}`);
    expect(bash("S1", "show ipv6 bgp summary")).toContain(B);
  });

  it("removing the neighbor closes the session and withdraws the routes of both sides", () => {
    up();
    klish("S1", "configure terminal", "router bgp 65001", `no neighbor ${B}`, "end");
    advance(5000);
    expect(peer("S1", B)).toBeUndefined();
    expect(peer("S3", A).state).not.toBe("Established");
    for (const d of ["S1", "S3"]) expect([...byName(d).routingTable, ...byName(d).routingTable6].filter((r) => r.type === "bgp")).toEqual([]);
  });

  it("goes down with the link", () => {
    up();
    klish("S1", "configure terminal", "interface Ethernet 1", "shutdown", "end");
    advance(2000);
    expect(peer("S1", B).state).not.toBe("Established");
  });

  it("rejects link-local and malformed addresses; unnumbered peers say that they are not simulated", () => {
    klish("S1", "configure terminal", "router bgp 65001");
    expect(klish("S1", "neighbor 2001:db8::zz")).toMatch(/Error|Usage/);
    expect(klish("S1", "neighbor interface Ethernet 1")).toContain("not simulated");
    expect(klish("S1", "remote-as external")).toContain("not simulated");
    expect(klish("S1", "exit", "neighbor fe80::1")).toContain("global IPv4 or IPv6 addresses only");
  });
});

describe("remote-as internal | external", () => {
  it("external: any AS but our own, kept as `external` in the configuration", () => {
    up("external", "external");
    expect(peer("S1", B).state).toBe("Established");
    expect(bash("S1", "show ipv6 bgp summary")).toContain("65003");
    expect(klish("S1", "show running-configuration bgp")).toContain("remote-as external");
  });

  it("internal does not match a peer in another AS: OPEN error, Bad Peer AS", () => {
    up("internal", "65001");
    expect(peer("S1", B).state).not.toBe("Established");
    expect(peer("S3", A).lastReset?.notify).toMatchObject({ code: 2, subcode: 2 });
  });
});

describe("clear bgp", () => {
  it.each(["clear bgp all *", "clear bgp ipv4 unicast *", `clear bgp ipv6 unicast ${B}`, "clear bgp all 65003", "clear bgp ipv4 unicast vrf default external"])("%s resets the session, which comes back", (cmd) => {
    up();
    const before = peer("S1", B).established;
    expect(klish("S1", cmd).trim()).toBe("");
    advance(1000);
    expect(peer("S1", B).state).not.toBe("Established");
    expect(peer("S3", A).lastReset?.notify).toMatchObject({ code: 6, subcode: 4, dir: "received" });
    advance(60_000);
    expect(peer("S1", B).state).toBe("Established");
    expect(peer("S1", B).established).toBe(before + 1);
  });

  it("soft in sends ROUTE-REFRESH and the peer sends its routes again, without a reset", () => {
    up();
    const p = { ...peer("S1", B), rcvd: { ...peer("S1", B).rcvd }, sent: { ...peer("S1", B).sent } };
    klish("S1", "clear bgp ipv4 unicast * soft in");
    advance(1000);
    const q = peer("S1", B);
    expect(q.state).toBe("Established");
    expect(q.dropped).toBe(p.dropped);
    expect(q.sent.refresh).toBe(p.sent.refresh + 1);
    expect(q.rcvd.update).toBe(p.rcvd.update + 1);
    klish("S1", "clear bgp ipv4 unicast * out");
    advance(1000);
    expect(peer("S1", B).sent.update).toBe(p.sent.update + 1);
    expect(peer("S1", B).state).toBe("Established");
  });

  it("names an unknown neighbor or AS", () => {
    up();
    expect(klish("S1", "clear bgp ipv4 unicast 9.9.9.9")).toContain('Unknown neighbor - "9.9.9.9"');
    expect(klish("S1", "clear bgp ipv4 unicast 64999")).toContain("No IPv4 Unicast peer is configured with AS 64999");
    expect(klish("S1", "clear bgp ipv4 unicast nonsense")).toContain("Invalid input");
    advance(1000);
    expect(peer("S1", B).state).toBe("Established");
  });
});

describe("clear ipv6 neighbors", () => {
  it("removes all, one address or one interface; traffic resolves them again", () => {
    up();
    const has = () => byName("S1").ndpTable.some((e) => e.ip === B);
    expect(has()).toBe(true);
    klish("S1", "clear ipv6 neighbors interface Ethernet 2");
    expect(has()).toBe(true);
    klish("S1", "clear ipv6 neighbors 2001:db8:13::99");
    expect(has()).toBe(true);
    expect(klish("S1", `clear ipv6 neighbors ${B}`)).toContain("cleared successfully");
    expect(has()).toBe(false);
    expect(bash("S1", `ping6 -c 1 ${B}`)).toContain("1 received");
    expect(has()).toBe(true);
    klish("S1", "clear ipv6 neighbors vrf all");
    expect(byName("S1").ndpTable).toEqual([]);
  });
});
