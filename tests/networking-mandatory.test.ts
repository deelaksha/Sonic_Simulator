/**
 * The 36 mandatory tests of the networking audit, numbered as in the request
 * (REGRESSION_TEST_REPORT.md). Each goes through the store, as the UI does.
 * What needs two browser tabs is in scripts/e2e-topology.mjs; a function the
 * simulator does not have is an `it.skip` titled "UNSUPPORTED".
 */
import { readFileSync } from "fs";
import { join } from "path";
import { setGrammar } from "../lib/sonic/grammar";
import "../lib/commands/sonic-cli/features";
import "../lib/labs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";
import type { Frame } from "../lib/models/packet";
import type { SimEvent } from "../lib/engine";
import { projectTables } from "../lib/sonicdb/project";
import { DbName } from "../lib/sonicdb/schema";
import { ospfRuntime } from "../lib/protocols/ospf-daemon";
import { peekBgpRuntime } from "../lib/protocols/bgp-daemon";
import { getStpPortState } from "../lib/protocols/stp-daemon";
import { registerDataPlaneHook } from "../lib/control/hooks";
import { l4Payload } from "../lib/control/packet";
import { bytesToFrame } from "../lib/packetgen/frame";
import { peekFeatureState } from "../lib/models/feature-state";
import { QueueCounters } from "../lib/protocols/qos-model";
import { decodeDatagram } from "../lib/sflow/datagram";
import { peekCollector } from "../lib/sflow/collector";
import { frameToBytes, inetChecksum } from "../lib/sflow/wire";

setGrammar(JSON.parse(readFileSync(join(process.cwd(), "data/sonic-cli-grammar.json"), "utf8")));

const dev = (id: string) => S().network.devices[id];
const port = (id: string, name: string) => dev(id).interfaces.find((i) => i.name === name)!;
const run = (id: string, cmd: string) => out(S().execCommand(id, cmd));
const on = (name: string, cmd: string) => run(byName(name).id, cmd);
/** KLISH configuration; every line must be accepted. */
function cfg(id: string, ...lines: string[]) {
  expect(S().runCliScript(id, ["configure terminal", ...lines, "end"]).map((o) => o.text)).toEqual([]);
}
const db = (id: string, name: DbName, table: string) => projectTables(dev(id), name)[table] ?? {};
const asic = (id: string, type: string) => Object.keys(db(id, "ASIC_DB", "ASIC_STATE")).filter((k) => k.startsWith(`SAI_OBJECT_TYPE_${type}:`));
const sent = (from: string, f: (x: Frame) => unknown = () => true) => S().events.filter((e) => e.type === "FRAME_SENT" && e.deviceId === from && e.frame && f(e.frame));
const echo = (f: Frame) => f.icmp?.type === "echo-request";
const dropped = (re: RegExp) => S().events.some((e: SimEvent) => e.type === "FRAME_DROPPED" && re.test(e.message));
const OK = /1 received, 0% packet loss/;
const LOST = /0 received/;

function host(type: "pc" | "server", ip?: string, gw?: string): string {
  const id = S().addDevice(type);
  if (ip) S().setInterfaceIp(id, `${id}-if0`, ip, 24);
  if (gw) S().setDefaultGateway(id, gw);
  return id;
}
const pc = (ip?: string, gw?: string) => host("pc", ip, gw);
const sw = (ports = 4) => S().addDevice("switch", undefined, ports);
function cable(a: string, ai: number, b: string, bi: number) {
  expect(S().connect(a, `${a}-if${ai}`, b, `${b}-if${bi}`).ok).toBe(true);
}
const link = (a: string, b: string) => S().network.connections.find((c) => [c.a.deviceId, c.b.deviceId].sort().join() === [a, b].sort().join())!;
const access = (n: number, vlan: number) => [`interface Ethernet ${n}`, `switchport access Vlan ${vlan}`, "exit"];
const routedPort = (n: number, cidr: string) => [`interface Ethernet ${n}`, `ip address ${cidr}`, "exit"];

/** A ─ Ethernet0 SW Ethernet1 ─ B */
function lan(a: string, b: string) {
  const s = sw();
  cable(a, 0, s, 0);
  cable(b, 0, s, 1);
  return s;
}
/** Two subnets behind one switch with routed ports. */
function routed(b: "pc" | "server" = "pc") {
  const [h1, h2] = [pc("10.0.10.1", "10.0.10.254"), host(b, "10.0.20.1", "10.0.20.254")];
  const s = lan(h1, h2);
  cfg(s, ...routedPort(0, "10.0.10.254/24"), ...routedPort(1, "10.0.20.254/24"));
  return { a: h1, b: h2, s };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(40_000_000);
  resetAll();
  S().newLab();
});
afterEach(() => {
  S().stopTraffic();
  vi.useRealTimers();
});

describe("Ethernet, ARP and VLANs", () => {
  it("1. same-subnet communication", () => {
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    const s = lan(a, b);
    expect(run(a, "ping -c 1 10.0.0.2")).toMatch(OK);
    expect(sent(s, echo)[0].frame!.ipv4!.ttl).toBe(sent(a, echo)[0].frame!.ipv4!.ttl); // switching leaves the TTL alone
  });

  it("2. different subnets without a gateway do not talk", () => {
    const a = pc("10.0.0.1");
    lan(a, pc("10.0.9.2"));
    expect(run(a, "ping -c 1 10.0.9.2")).toMatch(/Network is unreachable/);
    expect(sent(a)).toEqual([]);
  });

  it("3. routed interfaces", () => {
    const { a, b, s } = routed();
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    const [before, after] = [sent(a, echo)[0].frame!, sent(s, echo)[0].frame!];
    expect(after.ipv4!.ttl).toBe(before.ipv4!.ttl - 1);
    expect([after.ethernet.srcMac, after.ethernet.dstMac]).toEqual([port(s, "Ethernet1").mac, port(b, "eth0").mac]);
    for (const f of [before, after]) expect(inetChecksum(Array.from(frameToBytes(f)).slice(14, 34))).toBe(0);
  });

  it("4. inter-VLAN routing", () => {
    const [a, b] = [pc("10.0.10.1", "10.0.10.254"), pc("10.0.20.1", "10.0.20.254")];
    const s = lan(a, b);
    cfg(s, "interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Vlan 20", "ip address 10.0.20.254/24", "exit", ...access(0, 10), ...access(1, 20));
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    expect(dev(s).arpTable.map((e) => e.ip).sort()).toEqual(["10.0.10.1", "10.0.20.1"]);
  });

  it("5. the ARP table is empty, then resolution fills it", () => {
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    lan(a, b);
    expect([...dev(a).arpTable, ...dev(b).arpTable]).toEqual([]); // cabling teaches nobody anything
    run(a, "ping -c 1 10.0.0.2");
    const types = S().events.map((e) => e.type);
    expect(types.indexOf("ARP_REQUEST")).toBeLessThan(types.indexOf("ARP_REPLY"));
    expect(dev(a).arpTable[0]).toMatchObject({ ip: "10.0.0.2", mac: port(b, "eth0").mac, state: "reachable" });
  });

  it("6. static ARP creation and deletion, in the kernel, APPL_DB and ASIC_DB", () => {
    const { a, b, s } = routed();
    const mac = port(b, "eth0").mac;
    cfg(s, "interface Ethernet 1", `ip arp 10.0.20.1 ${mac}`);
    const places = () => [dev(s).arpTable.some((e) => e.ip === "10.0.20.1"), "Ethernet1:10.0.20.1" in db(s, "APPL_DB", "NEIGH_TABLE"), asic(s, "NEIGHBOR_ENTRY").some((k) => k.includes("10.0.20.1"))];
    expect(places()).toEqual([true, true, true]);
    run(a, "ping -c 1 10.0.20.1");
    expect(S().events.some((e) => e.type === "ARP_REQUEST" && e.deviceId === s)).toBe(false);
    cfg(s, "interface Ethernet 1", `no ip arp 10.0.20.1 ${mac}`);
    expect(places()).toEqual([false, false, false]);
    run(a, "ping -c 1 10.0.20.1");
    expect(S().events.some((e) => e.type === "ARP_REQUEST" && e.deviceId === s)).toBe(true); // resolved again, dynamically
  });

  it("7 and 8. unknown unicast floods; learned unicast takes one port", () => {
    const [a, b, c] = [pc("10.0.0.1"), pc("10.0.0.2"), pc("10.0.0.3")];
    const s = lan(a, b);
    cable(c, 0, s, 2);
    run(a, "ping -c 1 10.0.0.2");
    S().runCliScript(s, ["clear mac address-table dynamic all"]);
    run(a, "ping -c 1 10.0.0.2");
    expect(sent(s, echo).map((e) => e.interfaceName).sort()).toEqual(["Ethernet1", "Ethernet2"]);
    run(a, "ping -c 1 10.0.0.2");
    expect(sent(s, echo).map((e) => e.interfaceName)).toEqual(["Ethernet1"]);
  });

  it("9. a broadcast stays in its VLAN", () => {
    const [a, b, c] = [pc("10.0.0.1"), pc("10.0.0.2"), pc("10.0.0.3")];
    const s = lan(a, b);
    cable(c, 0, s, 2);
    cfg(s, "vlan 10", "vlan 20", ...access(0, 10), ...access(1, 10), ...access(2, 20));
    expect(run(a, "ping -c 1 10.0.0.3")).toMatch(LOST);
    expect(S().events.some((e) => e.deviceId === b)).toBe(true);
    expect(S().events.some((e) => e.deviceId === c)).toBe(false);
  });

  it("10 and 11. tags are added on the trunk and removed at the access port; changing the port changes the result", () => {
    const [a, b, s1, s2] = [pc("10.0.0.1"), pc("10.0.0.2"), sw(), sw()];
    cable(a, 0, s1, 0);
    cable(s1, 1, s2, 1);
    cable(s2, 0, b, 0);
    for (const s of [s1, s2]) cfg(s, "vlan 10", ...access(0, 10), "interface Ethernet 1", "switchport trunk allowed Vlan 10");
    expect(run(a, "ping -c 1 10.0.0.2")).toMatch(OK);
    expect([sent(a, echo)[0], sent(s1, echo)[0], sent(s2, echo)[0]].map((e) => e.frame!.vlan?.vlanId)).toEqual([undefined, 10, undefined]);
    cfg(s2, "interface Ethernet 1", "no switchport trunk allowed Vlan 10");
    expect(run(a, "ping -c 1 10.0.0.2")).toMatch(LOST);
    cfg(s2, "interface Ethernet 1", "switchport trunk allowed Vlan 10");
    expect(run(a, "ping -c 1 10.0.0.2")).toMatch(OK);
  });

  it("12. a MAC address moves with its host, and ages out", () => {
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    const s = lan(a, b);
    const at = () => dev(s).macTable.filter((m) => m.mac === port(a, "eth0").mac).map((m) => m.interfaceId);
    run(a, "ping -c 1 10.0.0.2");
    expect(at()).toEqual([`${s}-if0`]);
    S().disconnect(link(a, s).id);
    cable(a, 0, s, 3);
    run(a, "ping -c 1 10.0.0.2");
    expect(at()).toEqual([`${s}-if3`]);
    advance(700_000, 5000); // 600 s after the last frame
    expect(at()).toEqual([]);
    expect(asic(s, "FDB_ENTRY")).toEqual([]);
  });

  it("13. spanning tree breaks a loop of three switches", () => {
    const [x, y, z] = [sw(), sw(), sw()];
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    cable(x, 0, y, 0);
    cable(y, 1, z, 1);
    cable(z, 0, x, 1);
    cable(a, 0, x, 2);
    cable(b, 0, z, 2);
    advance(60_000, 1000);
    expect(run(a, "ping -c 1 10.0.0.2")).toMatch(OK);
    const links = [x, y, z].flatMap((s) => [0, 1].map((n) => getStpPortState(dev(s), `${s}-if${n}`, S().network)));
    expect(links.filter((st) => st === "BLOCKING")).toHaveLength(1);
    expect(S().events.length).toBeLessThan(200); // no storm
  });

  it("14. a LAG keeps forwarding when one member fails", () => {
    S().loadFeatureLab("lacp");
    advance(3000);
    const [s1, s2] = [byName("S1").id, byName("S2").id];
    S().disconnect(S().network.connections.find((c) => c.a.interfaceId === `${s1}-if0` && c.b.deviceId === s2)!.id);
    advance(300);
    expect(port(s1, "PortChannel1").operState).toBe("up");
    expect(on("H1", "ping -c 2 192.168.10.13")).toMatch(/2 received/);
  });
});

describe("IP forwarding", () => {
  /** A ─ S1 ═ S2 (10.0.12.0/30) and S1 ═ S3 (10.0.13.0/30); 10.9.9.1/24 exists behind S2 and S3. */
  function twoPaths() {
    const [a, s1, s2, s3] = [pc("10.0.1.1", "10.0.1.254"), sw(), sw(), sw()];
    cable(a, 0, s1, 0);
    cable(s1, 1, s2, 0);
    cable(s1, 2, s3, 0);
    cfg(s1, ...routedPort(0, "10.0.1.254/24"), ...routedPort(1, "10.0.12.1/30"), ...routedPort(2, "10.0.13.1/30"));
    cfg(s2, ...routedPort(0, "10.0.12.2/30"), "interface Loopback 0", "ip address 10.9.9.1/32", "exit", "ip route 0.0.0.0/0 10.0.12.1");
    cfg(s3, ...routedPort(0, "10.0.13.2/30"), "interface Loopback 0", "ip address 10.9.9.1/32", "exit", "ip route 0.0.0.0/0 10.0.13.1");
    return { a, s1, s2, s3 };
  }

  it("15. the longest prefix wins", () => {
    const { a, s1, s2, s3 } = twoPaths();
    cfg(s1, "ip route 10.9.0.0/16 10.0.12.2");
    expect(run(a, "ping -c 1 10.9.9.1")).toMatch(OK);
    expect(sent(s1, echo).map((e) => e.link!.toDeviceId)).toEqual([s2]);
    cfg(s1, "ip route 10.9.9.0/24 10.0.13.2");
    expect(run(a, "ping -c 1 10.9.9.1")).toMatch(OK);
    expect(sent(s1, echo).map((e) => e.link!.toDeviceId)).toEqual([s3]);
  });

  it("16. the default route is used when nothing else matches", () => {
    const { a, s1 } = twoPaths();
    expect(run(a, "ping -c 1 10.9.9.1")).toMatch(/Destination Net Unreachable/);
    cfg(s1, "ip route 0.0.0.0/0 10.0.12.2");
    expect(run(a, "ping -c 1 10.9.9.1")).toMatch(OK);
    expect(Object.keys(db(s1, "APPL_DB", "ROUTE_TABLE"))).toContain("0.0.0.0/0");
  });

  it("17. an unreachable destination: no route at the router, and a silent host", () => {
    const { a } = routed();
    expect(run(a, "ping -c 1 172.16.0.1")).toContain("From 10.0.10.254 icmp_seq=1 Destination Net Unreachable");
    expect(run(a, "ping -c 1 10.0.20.77")).toContain("From 10.0.10.254 icmp_seq=1 Destination Host Unreachable");
  });

  it("18. TTL expiration is reported by the router that dropped the packet", () => {
    const { a, b } = routed();
    expect(run(a, "ping -c 1 -t 1 10.0.20.1")).toContain("From 10.0.10.254 icmp_seq=1 Time to live exceeded");
    expect(S().events.some((e) => e.deviceId === b)).toBe(false);
    expect(run(a, "traceroute 10.0.20.1")).toMatch(/1\s+.*10\.0\.10\.254[\s\S]*2\s+.*10\.0\.20\.1/);
  });

  it("19. packets larger than the MTU are dropped, with a reason and a counter", () => {
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    const s = lan(a, b);
    cfg(s, "interface Ethernet 1", "mtu 1400");
    expect(run(a, "ping -c 1 -s 1400 10.0.0.2")).toMatch(LOST);
    expect(dropped(/Ethernet1: 1428-byte packet is too large to leave \(MTU 1400\)/)).toBe(true);
    expect(port(s, "Ethernet1").statistics.txDropped).toBe(1);
    expect(run(a, "ping -c 1 -s 1300 10.0.0.2")).toMatch(OK);
  });

  it("20. IPv6 neighbour discovery", () => {
    const [a, b] = [pc("10.0.0.1"), pc("10.0.0.2")];
    lan(a, b);
    run(a, "ip -6 addr add 2001:db8::1/64 dev eth0");
    run(b, "ip -6 addr add 2001:db8::2/64 dev eth0");
    expect(run(a, "ping6 -c 1 2001:db8::2")).toMatch(OK);
    const ns = sent(a, (f) => f.icmp6?.type === "neighbor-solicitation")[0].frame!;
    expect([ns.ethernet.dstMac.toLowerCase(), ns.ipv6!.dstIp, ns.ipv6!.hopLimit]).toEqual(["33:33:ff:00:00:02", "ff02::1:ff00:2", 255]);
    expect(dev(a).ndpTable.find((n) => n.ip === "2001:db8::2")).toMatchObject({ mac: port(b, "eth0").mac });
    expect(sent(a, (f) => f.arp)).toEqual([]);
  });

  it("21. VRFs are isolated from each other", () => {
    const { a, s } = routed();
    cfg(s, "ip vrf VrfRed", "interface Ethernet 1", "ip vrf forwarding VrfRed", "ip address 10.0.20.254/24");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/Destination Net Unreachable/);
    cfg(s, "interface Ethernet 0", "ip vrf forwarding VrfRed", "ip address 10.0.10.254/24");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
  });

  it("22. an ACL permits and denies, and names the rule", () => {
    const { a, s } = routed();
    cfg(s, "ip access-list T", "seq 10 permit icmp host 10.0.10.1 host 10.0.20.1", "seq 20 deny ip any any", "exit", "interface Ethernet 0", "ip access-group T in");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    expect(run(a, "nc -v 10.0.20.1 5000")).toMatch(/timed out/);
    expect(dropped(/ACL T seq 20 deny/)).toBe(true);
    S().runCliScript(s, ["show ip access-lists T"]);
    expect(S().terminals[s].map((l) => l.text).join("\n")).toMatch(/seq 10 permit icmp.*1 packets[\s\S]*seq 20 deny ip.*[1-9]\d* packets/);
  });
});

describe("services and transport", () => {
  it("23. DHCP: discover, offer, request, acknowledge, directly and over a relay", () => {
    S().loadFeatureLab("dhcprelay");
    const client = Object.values(S().network.devices).find((d) => d.type === "pc")!.id;
    expect(run(client, "dhclient eth0")).toMatch(/10\.1\.1\.100/);
    const kinds = S().events.filter((e) => e.type === "FRAME_SENT" && e.frame?.dhcp && e.deviceId !== client).map((e) => e.frame!.dhcp!.messageType);
    expect(kinds).toEqual(expect.arrayContaining(["discover", "offer", "request", "ack"]));
    expect(S().events.some((e) => e.type === "DHCP_RELAY")).toBe(true);
    expect(dev(client).interfaces[0].ipv4[0].address).toBe("10.1.1.100");

    S().newLab();
    const [c, d, s] = [pc(), S().addDevice("dhcp-server"), sw()];
    S().setInterfaceIp(d, `${d}-if0`, "10.0.0.1", 24);
    cable(c, 0, s, 0);
    cable(d, 0, s, 1);
    run(c, "dhclient eth0");
    expect(sent(c, (f) => f.dhcp).concat(sent(d, (f) => f.dhcp)).map((e) => e.frame!.dhcp!.messageType).sort()).toEqual(["ack", "discover", "offer", "request"]);
    expect(dev(c).interfaces[0].ipv4[0].address).toMatch(/^10\.0\.0\./);
  });

  it("24. DNS: an answer, a name that does not exist, a server that is not there", () => {
    const [a, d] = [pc("10.0.0.1"), S().addDevice("dns-server")];
    S().setInterfaceIp(d, `${d}-if0`, "10.0.0.53", 24);
    lan(a, d);
    expect(run(a, "nslookup www.example.com 10.0.0.53")).toMatch(/Address: \d+\.\d+\.\d+\.\d+$/);
    expect(run(a, "nslookup nosuch.invalid 10.0.0.53")).toMatch(/NXDOMAIN/);
    S().disconnect(S().network.connections.find((c) => [c.a.deviceId, c.b.deviceId].includes(d))!.id);
    expect(run(a, "nslookup www.example.com 10.0.0.53")).toMatch(/can't resolve/);
  });

  it("25. TCP: handshake, data, close; a lost segment is sent again", () => {
    const { a, b, s } = routed("server");
    const segs = (from: string) => sent(from, (f) => f.tcp).map((e) => e.frame!);
    expect(run(a, "curl http://10.0.20.1/")).toContain("Welcome to nginx!");
    expect(segs(a)[0].tcp!.flags).toEqual(["SYN"]);
    expect(segs(b)[0].tcp).toMatchObject({ flags: ["SYN", "ACK"], ack: (segs(a)[0].tcp!.seq + 1) >>> 0 });
    expect(segs(a).some((f) => f.tcp!.flags.includes("FIN"))).toBe(true);

    let lose = 1; // the network loses the first data segment
    registerDataPlaneHook({ id: "test-loss", portIngress: (_c, d, _i, f) => !(d.id === s && f.tcp?.flags.includes("PSH") && f.tcp.dstPort === 80 && lose-- > 0) });
    try {
      expect(run(a, "curl http://10.0.20.1/")).toContain("Welcome to nginx!");
    } finally {
      registerDataPlaneHook({ id: "test-loss" });
    }
    const data = segs(a).filter((f) => f.tcp!.flags.includes("PSH"));
    expect(data).toHaveLength(2);
    expect(data[1].tcp!.seq).toBe(data[0].tcp!.seq);

    cfg(s, "ip access-list NOTCP", "seq 10 deny tcp any any", "exit", "interface Ethernet 0", "ip access-group NOTCP in");
    expect(run(a, "curl http://10.0.20.1/")).toMatch(/Connection timed out/);
    expect(new Set(segs(a).map((f) => f.tcp!.seq)).size).toBe(1);
    expect(segs(a).length).toBeGreaterThan(2); // the SYN, again and again
  });
});

describe("routing protocols and overlays", () => {
  const between = (a: string, b: string) => link(byName(a).id, byName(b).id).id;

  it("26. OSPF forms adjacencies and converges after a failure", () => {
    S().loadFeatureLab("ospf");
    advance(11_000);
    expect(["S1", "S2", "S3"].flatMap((n) => ospfRuntime(byName(n))!.oifs.flatMap((o) => o.nbrs.map((x) => x.state)))).toEqual(Array(6).fill("Full"));
    const via = () => byName("S1").routingTable.filter((r) => r.type === "ospf" && r.destination === "192.168.3.0").map((r) => r.nextHop);
    expect(via()).toEqual(["10.0.13.2"]);
    S().disconnect(between("S1", "S3"));
    advance(45_000, 500);
    expect(via()).toEqual(["10.0.12.2"]);
    expect(on("H1", "ping -c 1 192.168.3.10")).toMatch(OK);
  });

  it("27. BGP exchanges routes and withdraws them", () => {
    S().loadFeatureLab("bgp");
    advance(5000);
    expect(Object.values(peekBgpRuntime(byName("S1"))!.peers).map((p) => p.state)).toEqual(["Established", "Established"]);
    const routes = () => byName("S1").routingTable.filter((r) => r.type === "bgp" && r.destination === "192.168.3.0");
    expect(routes()).toHaveLength(1);
    expect(on("H1", "ping -c 1 192.168.3.10")).toMatch(OK);
    cfg(byName("S3").id, "interface Ethernet 2", "shutdown");
    advance(5000);
    expect(routes()).toEqual([]);
    expect(Object.keys(db(byName("S1").id, "APPL_DB", "ROUTE_TABLE"))).not.toContain("192.168.3.0/24");
  });

  it("28. VXLAN encapsulates between the leaves and decapsulates at the far one", () => {
    S().loadFeatureLab("vxlan");
    advance(5000);
    const [h1, h2] = [byName("H1"), byName("H2")];
    expect(on("H1", `ping -c 1 ${h2.interfaces[0].ipv4[0].address}`)).toMatch(OK);
    const outer = sent(byName("LEAF1").id, (f) => f.udp?.dstPort === 4789).map((e) => e.frame!);
    const inner = outer.map((f) => ({ f, i: bytesToFrame(l4Payload(f)!.slice(8), "") })).find(({ i }) => i.icmp)!;
    expect(inner.f.ipv4).toMatchObject({ srcIp: "10.0.0.1", dstIp: "10.0.0.2" });
    expect(inner.i.ethernet.srcMac.toUpperCase()).toBe(h1.interfaces[0].mac.toUpperCase());
    expect(sent(byName("LEAF2").id, (f) => echo(f) && !f.udp)).toHaveLength(1);
  });

  it("29. MC-LAG survives the loss of one leg", () => {
    S().loadFeatureLab("mclag");
    advance(3000);
    expect(on("H3", "ping -c 1 192.168.10.11")).toMatch(OK);
    S().disconnect(between("P1", "S3"));
    advance(500);
    for (const t of ["192.168.10.11", "192.168.10.12"]) expect(on("H3", `ping -c 1 ${t}`)).toMatch(OK);
  });
});

describe("monitoring, QoS, state", () => {
  it("30. sFlow samples reach the collector and match the traffic", () => {
    S().loadFeatureLab("sflow");
    const [switchId, col, h1] = [...["switch", "server"].map((t) => Object.values(S().network.devices).find((d) => d.type === t)!.id), byName("PC1").id];
    cfg(switchId, "sflow enable", "sflow collector 192.168.200.16 6343", "interface Ethernet 0", "sflow sampling-rate 256");
    S().startTraffic({ srcDeviceId: h1, dstIp: "192.168.100.12", protocol: "udp", srcPort: 40000, dstPort: 5001, size: 200, count: 5120, intervalMs: 2, continuous: false });
    for (let t = 0; t < 30; t++) {
      advance(1000, 200);
      S().sflowTick(); // the page runs the agent once a second
    }
    const flows = peekCollector(dev(col))!.recent.flatMap((d) => decodeDatagram(d.bytes).samples).filter((x) => x.kind === "flow" && x.dsIndex === 1);
    expect(flows.length).toBeGreaterThan(5); // 5120 / 256 = 20 on average
    expect(flows.length).toBeLessThan(60);
    expect(flows[0]).toMatchObject({ samplingRate: 256, input: 1 });
  });

  it("31. DSCP picks the queue, and an overloaded port drops", () => {
    S().loadFeatureLab("qos");
    on("H3", "iperf3 -s");
    const q = () => peekFeatureState<QueueCounters>(byName("S1"), "qos-queues")?.Ethernet2 ?? [];
    on("H1", "iperf3 -c 192.168.3.10 -u -b 10M -S 184 -t 1"); // DSCP 46
    advance(1200);
    expect(q().flatMap((x, i) => (x.pkts ? [i] : []))).toEqual([5]);
    on("S1", "config interface speed Ethernet2 100");
    on("H1", "iperf3 -c 192.168.3.10 -u -b 200M -t 5");
    advance(2000);
    expect(q()[0].dropPkts).toBeGreaterThan(1000);
    expect(byName("S1").interfaces.find((i) => i.name === "Ethernet2")!.statistics.txDropped).toBe(q()[0].dropPkts);
  });

  it("32. interface shutdown and recovery", () => {
    const { a, b, s } = routed();
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    cfg(s, "interface Ethernet 1", "shutdown");
    expect(port(b, "eth0").operState).toBe("down");
    expect(Object.keys(db(s, "APPL_DB", "ROUTE_TABLE"))).not.toContain("10.0.20.0/24");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/Destination Net Unreachable/);
    cfg(s, "interface Ethernet 1", "no shutdown");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
  });

  it("33. deleting a cable and a device cleans up the far end", () => {
    const { a, b, s } = routed();
    run(a, "ping -c 1 10.0.20.1");
    S().disconnect(link(a, s).id);
    expect(dev(s).routingTable.some((r) => r.destination === "10.0.10.0")).toBe(false);
    S().removeDevice(b);
    advance(1000);
    expect(S().network.connections).toEqual([]);
    expect(dev(s).arpTable).toEqual([]);
    expect(asic(s, "NEIGHBOR_ENTRY")).toEqual([]);
  });

  it.skip("34. cross-tab packet capture — needs two browser tabs: scripts/e2e-topology.mjs", () => {});

  it("35. a restored session has the same devices, configuration and forwarding", async () => {
    const { a, s } = routed();
    const id = (await S().saveToCloud("Audit")).id!;
    S().newLab();
    expect(Object.keys(S().network.devices)).toEqual([]);
    await S().loadFromCloud(id);
    expect(port(s, "Ethernet0").ipv4).toEqual([{ address: "10.0.10.254", prefix: 24 }]);
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
  });

  it("36. CONFIG_DB, APPL_DB, ASIC_DB and the forwarding state agree, and follow a deletion", () => {
    const { a, s } = routed();
    run(a, "ping -c 1 10.0.20.1");
    const neigh = dev(s).arpTable.map((e) => e.ip).sort();
    expect(Object.keys(db(s, "CONFIG_DB", "INTERFACE")).filter((k) => k.includes("|")).sort()).toEqual(["Ethernet0|10.0.10.254/24", "Ethernet1|10.0.20.254/24"]);
    expect(Object.keys(db(s, "APPL_DB", "NEIGH_TABLE")).map((k) => k.split(":")[1]).sort()).toEqual(neigh);
    for (const ip of neigh) expect(asic(s, "NEIGHBOR_ENTRY").filter((k) => k.includes(`"${ip}"`))).toHaveLength(1);
    for (const net of ["10.0.10.0/24", "10.0.20.0/24"]) {
      expect(Object.keys(db(s, "APPL_DB", "ROUTE_TABLE"))).toContain(net);
      expect(asic(s, "ROUTE_ENTRY").filter((k) => k.includes(net))).toHaveLength(1);
    }
    cfg(s, "interface Ethernet 1", "no ip address 10.0.20.254/24");
    expect(Object.keys(db(s, "CONFIG_DB", "INTERFACE"))).not.toContain("Ethernet1|10.0.20.254/24");
    expect(Object.keys(db(s, "APPL_DB", "ROUTE_TABLE"))).not.toContain("10.0.20.0/24");
    expect(asic(s, "ROUTE_ENTRY").filter((k) => k.includes("10.0.20.0/24"))).toEqual([]);
  });
});
