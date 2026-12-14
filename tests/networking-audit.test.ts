/**
 * Defects found by the networking audit (NETWORKING_BUG_REPORT.md). Each test
 * failed before its fix; the number in the title is the bug number in the report.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { setGrammar } from "../lib/sonic/grammar";
import "../lib/commands/sonic-cli/features";
import "../lib/labs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { Simulation } from "../lib/engine/simulation";
import { registerDataPlaneHook } from "../lib/control/hooks";
import { tcpConnect } from "../lib/protocols/tcp-stack";
import { formatPacket } from "../lib/commands/tcpdump";
import { toPcap } from "../lib/trace/pcap";
import { ospfRuntime } from "../lib/protocols/ospf-daemon";
import { buildFrame } from "../lib/protocols/ethernet";
import { peekCollector } from "../lib/sflow/collector";
import { decodeDatagram } from "../lib/sflow/datagram";
import { frameToBytes, inetChecksum } from "../lib/sflow/wire";
import type { Frame } from "../lib/models/packet";

setGrammar(JSON.parse(readFileSync(join(process.cwd(), "data/sonic-cli-grammar.json"), "utf8")));

const S = () => useLabStore.getState();
const run = (id: string, c: string) => S().execCommand(id, c).output.map((o) => o.text).join("\n");
const dev = (id: string) => S().network.devices[id];
const port = (id: string, name: string) => dev(id).interfaces.find((i) => i.name === name)!;
const sent = () => S().events.filter((e) => e.type === "FRAME_SENT").map((e) => e.frame!);

function pc(ip: string, gw?: string, type: "pc" | "server" = "pc") {
  const id = S().addDevice(type);
  S().setInterfaceIp(id, `${id}-if0`, ip, 24);
  if (gw) S().setDefaultGateway(id, gw);
  return id;
}
/** A switch whose terminal is at the Linux shell. */
function shellSwitch(...commands: string[]) {
  const id = S().addDevice("switch", undefined, 8);
  for (const c of ["exit", ...commands]) run(id, c);
  return id;
}
const cable = (a: string, b: string, n: number) => expect(S().connect(a, `${a}-if0`, b, `${b}-if${n}`).ok).toBe(true);

/** PC1 10.0.10.1 — SW Ethernet0 .254 | Ethernet1 .254 — PC2/server 10.0.20.1 */
function routed(type: "pc" | "server" = "pc") {
  const a = pc("10.0.10.1", "10.0.10.254");
  const b = pc("10.0.20.1", "10.0.20.254", type);
  const sw = shellSwitch("sudo config interface ip add Ethernet0 10.0.10.254/24", "sudo config interface ip add Ethernet1 10.0.20.254/24");
  cable(a, sw, 0);
  cable(b, sw, 1);
  return { a, b, sw };
}

beforeEach(() => S().newLab());

describe("IPv4 forwarding and ICMP errors", () => {
  it("1. two VRFs may use the same addresses: each keeps its own neighbours", () => {
    const hosts = ["10.0.0.1", "10.0.0.1", "20.0.1.1", "20.0.1.1"].map((ip) => pc(ip, ip.replace(/1$/, "254")));
    const sw = shellSwitch(
      "sudo config vrf add VrfA", "sudo config vrf add VrfB",
      ...[0, 2].map((n) => `sudo config vrf member add VrfA Ethernet${n}`), ...[1, 3].map((n) => `sudo config vrf member add VrfB Ethernet${n}`),
      ...[0, 1].map((n) => `sudo config interface ip add Ethernet${n} 10.0.0.254/24`), ...[2, 3].map((n) => `sudo config interface ip add Ethernet${n} 20.0.1.254/24`),
    );
    hosts.forEach((h, n) => cable(h, sw, n));
    for (const h of [hosts[0], hosts[1], hosts[0]]) expect(run(h, "ping -c 1 20.0.1.1")).toContain("1 received");
    const rows = run(sw, "show arp").split("\n").filter((l) => l.startsWith("10.0.0.1 "));
    expect(rows.map((r) => r.split(/\s+/)[2]).sort()).toEqual(["Ethernet0", "Ethernet1"]);
    expect(dev(hosts[2]).interfaces[0].statistics.rxFrames).toBeGreaterThan(0);
    expect(dev(hosts[3]).interfaces[0].statistics.rxFrames).toBeGreaterThan(0);
  });

  it("2. a router that gets no ARP answer tells the sender: host unreachable (type 3 code 1)", () => {
    const { a } = routed();
    const out = run(a, "ping -c 1 10.0.20.77");
    expect(out).toContain("From 10.0.10.254 icmp_seq=1 Destination Host Unreachable");
    expect(sent().some((f) => f.icmp?.type === "dest-unreachable" && f.icmp.code === 1)).toBe(true);
  });

  it("3. never answers an ICMP error with another ICMP error", () => {
    const { a, sw } = routed();
    run(a, "ping -c 1 10.0.20.1");
    const sim = new Simulation(structuredClone(S().network));
    const f = buildFrame(
      { srcMac: port(a, "eth0").mac, dstMac: port(sw, "Ethernet0").mac, etherType: "IPv4", payloadBytes: 56, summary: "error" },
      { ipv4: { srcIp: "10.0.10.1", dstIp: "99.9.9.9", ttl: 64, protocol: "ICMP", identification: 1 }, icmp: { type: "time-exceeded", code: 0, identifier: 0, sequence: 0 } } as Partial<Frame>,
    );
    sim.transmit(a, `${a}-if0`, f);
    expect(sim.events.filter((e) => e.type === "FRAME_SENT").length).toBe(1); // only the one injected here
  });

  it("4. a host reaches its own address and 127.0.0.1 without sending anything", () => {
    const { a, sw } = routed();
    for (const [d, ip] of [[a, "10.0.10.1"], [a, "127.0.0.1"], [sw, "10.0.10.254"]]) {
      expect(run(d, `ping -c 1 ${ip}`), ip).toContain(`bytes from ${ip}: icmp_seq=1 ttl=64`);
      expect(S().events.some((e) => e.type === "FRAME_SENT"), ip).toBe(false);
    }
  });

  it("5. a router answers ARP with the MAC of the port the question arrived on", () => {
    const { a, sw } = routed();
    run(a, "sudo ip addr del 10.0.10.1/24 dev eth0");
    S().setInterfaceIp(a, `${a}-if0`, "10.0.10.1", 16); // wrong mask: thinks 10.0.20.254 is on its own network
    expect(run(a, "ping -c 1 10.0.20.254")).toContain("1 received");
    expect(dev(a).arpTable.find((e) => e.ip === "10.0.20.254")?.mac).toBe(port(sw, "Ethernet0").mac);
  });

  it("6. a broadcast address is sent as an Ethernet broadcast, never looked up with ARP, and not routed", () => {
    const { a, b } = routed();
    expect(run(a, "ping -c 1 10.0.10.255")).toContain("Do you want to ping broadcast? Then -b");
    run(a, "ping -c 1 -b 10.0.10.255");
    expect(sent().some((f) => f.arp?.targetIp === "10.0.10.255")).toBe(false);
    expect(sent().find((f) => f.icmp)?.ethernet.dstMac).toBe("FF:FF:FF:FF:FF:FF");
    const before = port(b, "eth0").statistics.rxFrames;
    run(a, "ping -c 1 10.0.20.255"); // directed broadcast of somebody else's network
    expect(port(b, "eth0").statistics.rxFrames).toBe(before);
  });
});

describe("MTU", () => {
  it("7. a packet larger than the MTU leaves as fragments and is put together again by the receiver", () => {
    const { a } = routed();
    expect(run(a, "ping -c 1 -s 3000 10.0.20.1")).toContain("3008 bytes from 10.0.20.1");
    const req = sent().filter((f) => f.ipv4?.srcIp === "10.0.10.1" && f.ethernet.srcMac === port(a, "eth0").mac && f.ipv4.protocol === "ICMP");
    expect(req.map((f) => f.ipv4!.fragmentOffset ?? 0)).toEqual([0, 1480, 2960]);
    expect(req.map((f) => !!f.ipv4!.moreFragments)).toEqual([true, true, false]);
    expect(req.every((f) => f.meta.sizeBytes <= 1518)).toBe(true);
    expect(new Set(req.map((f) => f.ipv4!.identification)).size).toBe(1);
    // The bytes agree: lengths, offsets, and an ICMP checksum over the whole message.
    const l3 = req.map((f) => Array.from(frameToBytes(f)).slice(14));
    const parts = l3.map((b) => b.slice(20, (b[2] << 8) | b[3]));
    expect(l3.map((b) => ((b[6] & 0x1f) << 8 | b[7]) * 8)).toEqual([0, 1480, 2960]);
    for (const b of l3) expect(inetChecksum(b.slice(0, 20))).toBe(0);
    expect(inetChecksum(parts.flat())).toBe(0);
    expect(parts.flat().length).toBe(3008);
  });

  it("8. a router with a smaller MTU reports it (type 3 code 4), and the sender remembers the path MTU", () => {
    const { a, b, sw } = routed();
    run(b, "ip link set eth0 mtu 1400"); // both ends of a cable need the same MTU
    expect(run(sw, "sudo config interface mtu Ethernet1 1400")).not.toMatch(/unknown|Usage/);
    const out = run(a, "ping -c 3 -s 1472 10.0.20.1");
    expect(out).toContain("From 10.0.10.254 icmp_seq=1 Frag needed and DF set (mtu = 1400)");
    expect(out).toContain("icmp_seq=2 ttl=63");
    expect(out).toContain("3 packets transmitted, 2 received");
    expect(run(a, "ping -c 1 -M do -s 1472 10.0.20.1")).toContain("mtu=1400");
  });

  it("8b. without DF the router itself cuts the packet", () => {
    const { a, b, sw } = routed();
    run(b, "ip link set eth0 mtu 1400");
    run(sw, "sudo config interface mtu Ethernet1 1400");
    expect(run(a, "ping -c 1 -M dont -s 1472 10.0.20.1")).toContain("1 received");
    const out = sent().filter((f) => f.ethernet.srcMac === port(sw, "Ethernet1").mac && f.ipv4?.dstIp === "10.0.20.1" && f.ipv4.protocol === "ICMP");
    expect(out.map((f) => f.ipv4!.fragmentOffset ?? 0)).toEqual([0, 1376]);
  });

  it("9. a switch drops a frame that is too large for the port and counts it", () => {
    const a = pc("10.0.0.1"), b = pc("10.0.0.2");
    const sw = shellSwitch("sudo config interface mtu Ethernet1 1400");
    cable(a, sw, 0);
    cable(b, sw, 1);
    expect(run(a, "ping -c 1 -s 1000 10.0.0.2")).toContain("1 received");
    expect(run(a, "ping -c 1 -s 1472 10.0.0.2")).toContain("0 received");
    expect(S().events.some((e) => e.type === "FRAME_DROPPED" && /MTU 1400/.test(e.message))).toBe(true);
    expect(port(sw, "Ethernet1").statistics.txDropped).toBe(1);
  });

  it("10. the MTU is one setting: every command and database shows it", () => {
    const sw = shellSwitch("sudo config interface mtu Ethernet4 1400");
    expect(run(sw, "show interfaces status Ethernet4")).toMatch(/Ethernet4\s.*\s1400\s/);
    expect(run(sw, "sonic-db-cli CONFIG_DB HGET 'PORT|Ethernet4' mtu")).toContain("1400");
    expect(run(sw, "sonic-db-cli APPL_DB HGET PORT_TABLE:Ethernet4 mtu")).toContain("1400");
    expect(run(sw, "ip link show Ethernet4")).toContain("mtu 1400");
    expect(run(sw, "sudo config interface mtu Ethernet4 20000")).toContain("is not in the range 68<=x<=9216");
    S().runCliScript(sw, ["configure terminal", "interface Ethernet 5", "mtu 2000", "end"]);
    expect(port(sw, "Ethernet5").mtu).toBe(2000);
  });
});

describe("Ethernet switching", () => {
  const broadcastFrame = (vlan?: Frame["vlan"]) =>
    ({ ...buildFrame({ srcMac: "02:AA:00:00:00:01", dstMac: "FF:FF:FF:FF:FF:FF", etherType: "IPv4", payloadBytes: 50, summary: "x" }, { ipv4: { srcIp: "1.1.1.1", dstIp: "255.255.255.255", ttl: 1, protocol: "UDP", identification: 0 } } as Partial<Frame>), vlan });
  /** PC — SW1 ═trunk VLAN 10═ SW2 ═trunk VLAN 10═ SW3 */
  function trunks() {
    const [s1, s2, s3] = [0, 1, 2].map(() => shellSwitch("sudo config vlan add 10", "sudo config vlan member add 10 Ethernet4", "sudo config vlan member add 10 Ethernet5"));
    expect(S().connect(s1, `${s1}-if4`, s2, `${s2}-if4`).ok && S().connect(s2, `${s2}-if5`, s3, `${s3}-if5`).ok).toBe(true);
    return { s1, s2, s3 };
  }

  it("11. the 802.1Q priority survives from trunk to trunk", () => {
    const { s1, s2 } = trunks();
    const sim = new Simulation(structuredClone(S().network));
    sim.transmit(s1, `${s1}-if4`, broadcastFrame({ vlanId: 10, priority: 5 }));
    const out = sim.events.find((e) => e.type === "FRAME_SENT" && e.deviceId === s2 && e.interfaceId === `${s2}-if5`);
    expect(out?.frame?.vlan).toEqual({ vlanId: 10, priority: 5 });
  });

  it("12. a trunk that does not carry the untagged VLAN drops untagged frames", () => {
    const { s1, s2 } = trunks();
    const net = structuredClone(S().network);
    net.devices[s2].interfaces.find((i) => i.name === "Ethernet4")!.vlan.allowedVlans = [10];
    const sim = new Simulation(net);
    sim.transmit(s1, `${s1}-if4`, broadcastFrame());
    expect(sim.events.some((e) => e.type === "FRAME_DROPPED" && e.deviceId === s2 && /VLAN 1 not allowed on trunk/.test(e.message))).toBe(true);
    expect(sim.state.devices[s2].macTable).toEqual([]);
  });

  it("13. an access port takes a priority-tagged frame (VLAN ID 0) as untagged", () => {
    const a = pc("10.0.0.1"), b = pc("10.0.0.2"), sw = shellSwitch();
    cable(a, sw, 0);
    cable(b, sw, 1);
    const sim = new Simulation(structuredClone(S().network));
    sim.transmit(a, `${a}-if0`, broadcastFrame({ vlanId: 0, priority: 5 }));
    const at = sim.events.find((e) => e.type === "FRAME_RECEIVED" && e.deviceId === b);
    expect(at).toBeTruthy();
    expect(at!.frame!.vlan).toBeUndefined();
  });

  it("14. a static MAC entry does not move to another port", () => {
    const a = pc("10.0.0.1"), b = pc("10.0.0.2"), sw = shellSwitch();
    cable(a, sw, 0);
    cable(b, sw, 1);
    run(sw, `sudo config mac add 1 ${port(a, "eth0").mac} Ethernet5`);
    run(a, "ping -c 1 10.0.0.2");
    expect(dev(sw).macTable.filter((e) => e.mac === port(a, "eth0").mac).map((e) => [e.interfaceId, !!e.static])).toEqual([[`${sw}-if5`, true]]);
  });

  it("15. the reason for a drop is the real one", () => {
    const a = pc("10.0.0.1"), b = pc("10.0.0.2"), sw = shellSwitch();
    cable(a, sw, 0);
    cable(b, sw, 1);
    run(sw, `sudo config mac add 1 ${port(b, "eth0").mac} Ethernet5`); // a port with no cable
    run(a, "ping -c 1 10.0.0.2");
    const drop = S().events.find((e) => e.type === "FRAME_DROPPED" && e.deviceId === sw);
    expect(drop?.message).toContain("Ethernet5 is down");
    expect(drop?.message).not.toContain("ingress port");
  });
});

describe("transport and applications", () => {
  it("16. curl is a TCP connection: handshake, request, answer, close", () => {
    const { a, b, sw } = routed("server");
    const out = run(a, "curl http://10.0.20.1/");
    expect(out).toContain("Welcome to nginx!");
    const from = sent().filter((f) => f.tcp && f.ethernet.srcMac === port(a, "eth0").mac);
    expect(from.map((f) => f.tcp!.flags.join(",")).slice(0, 3)).toEqual(["SYN", "ACK", "PSH,ACK"]);
    expect(sent().some((f) => f.icmp)).toBe(false);
    // Nothing listens on a PC; an access list on the way makes it time out.
    expect(run(b, "curl http://10.0.10.1/")).toContain("Connection refused");
    for (const c of ["acl table add WEB -t ip", "acl rule add WEB 10 deny tcp any any eq 80", "acl rule add WEB 20 permit ip any any", "acl bind WEB Ethernet0 ingress"]) run(sw, `sudo config ${c}`);
    const blocked = run(a, "curl http://10.0.20.1/");
    expect(blocked).toContain("Connection timed out");
    expect(blocked).not.toContain("nginx");
  });

  it("17. a UDP datagram for a closed port is answered with port unreachable (type 3 code 3)", () => {
    const { a } = routed();
    run(a, "nc -u -z 10.0.20.1 5000");
    expect(sent().some((f) => f.icmp?.type === "dest-unreachable" && f.icmp.code === 3 && f.ipv4?.dstIp === "10.0.10.1")).toBe(true);
  });

  it("18. the bytes of an ICMP error contain the packet that caused it (RFC 792)", () => {
    const { a } = routed();
    run(a, "ping -c 1 99.9.9.9");
    const err = sent().find((f) => f.icmp?.type === "dest-unreachable")!;
    const b = Array.from(frameToBytes(err)).slice(14);
    const inner = b.slice(28);
    expect(b.slice(24, 28)).toEqual([0, 0, 0, 0]);
    expect(inner.slice(12, 20)).toEqual([10, 0, 10, 1, 99, 9, 9, 9]);
    expect(inetChecksum(inner.slice(0, 20))).toBe(0);
    expect(inner[20]).toBe(8); // echo request
    expect(inetChecksum(b.slice(20, (b[2] << 8) | b[3]))).toBe(0);
  });
});

describe("IPv6", () => {
  /** PC1 2001:db8:a::1 — SW Ethernet0 ::fe | Ethernet1 ::fe — PC2 2001:db8:b::1 */
  function routed6() {
    const [a, b] = [pc("10.0.10.1"), pc("10.0.20.1")];
    const sw = shellSwitch();
    cable(a, sw, 0);
    cable(b, sw, 1);
    S().runCliScript(sw, ["configure terminal", "interface Ethernet 0", "ipv6 address 2001:db8:a::fe/64", "exit", "interface Ethernet 1", "ipv6 address 2001:db8:b::fe/64", "end"]);
    for (const [h, net] of [[a, "a"], [b, "b"]]) {
      run(h, `ip -6 addr add 2001:db8:${net}::1/64 dev eth0`);
      run(h, `ip -6 route add default via 2001:db8:${net}::fe`);
    }
    return { a, b, sw };
  }

  it("19. a host and a switch answer a ping to their own address", () => {
    const { a, sw } = routed6();
    expect(run(a, "ping6 -c 1 2001:db8:b::1")).toContain("1 received");
    expect(run(a, "ping6 -c 1 2001:db8:a::1")).toContain("1 received");
    expect(run(sw, "ping6 -c 1 2001:db8:a::fe")).toContain("1 received");
    expect(run(a, "ping6 -c 1 ::1")).toContain("1 received");
  });

  it("20. a router never fragments: it answers Packet Too Big, and the sender fragments no more than it must", () => {
    const { a, b, sw } = routed6();
    run(b, "ip link set eth0 mtu 1400");
    run(sw, "sudo config interface mtu Ethernet1 1400");
    const out = run(a, "ping6 -c 2 -s 1452 2001:db8:b::1");
    expect(out).toContain("From 2001:db8:a::fe icmp_seq=1 Packet too big: mtu=1400");
    expect(run(a, "ping6 -c 1 -s 1352 2001:db8:b::1")).toContain("1360 bytes from 2001:db8:b::1");
  });

  it("21. a router reports a silent neighbour as address unreachable", () => {
    const { a } = routed6();
    expect(run(a, "ping6 -c 1 2001:db8:b::99")).toContain("From 2001:db8:a::fe icmp_seq=1 Destination unreachable: Address unreachable");
  });

  it("22. neighbour discovery and echo are real bytes with a valid checksum", () => {
    const { a } = routed6();
    run(a, "ping6 -c 1 2001:db8:a::fe");
    const frames = sent().filter((f) => f.icmp6 && !f.rawL3);
    expect(new Set(frames.map((f) => f.icmp6!.type))).toEqual(new Set(["neighbor-solicitation", "neighbor-advertisement", "echo-request", "echo-reply"]));
    for (const f of frames) {
      const l3 = Array.from(frameToBytes(f)).slice(14);
      const len = (l3[4] << 8) | l3[5];
      expect([l3[0], l3[6], l3[7]]).toEqual([0x60, 58, f.ipv6!.hopLimit]);
      expect(inetChecksum([...l3.slice(8, 40), 0, 0, l3[4], l3[5], 0, 0, 0, 58, ...l3.slice(40, 40 + len)])).toBe(0);
      expect(l3[40]).toBe({ "neighbor-solicitation": 135, "neighbor-advertisement": 136, "echo-request": 128, "echo-reply": 129 }[f.icmp6!.type as string]);
    }
  });
});

describe("services and routing protocols", () => {
  const udpData = (f: Frame) => Array.from(frameToBytes(f)).slice(42, 34 + f.udp!.length);

  it("23. DNS messages are real bytes, and an unknown name is NXDOMAIN", () => {
    const a = pc("10.0.0.1"), d = S().addDevice("dns-server");
    S().setInterfaceIp(d, `${d}-if0`, "10.0.0.53", 24);
    expect(S().connect(a, `${a}-if0`, d, `${d}-if0`).ok).toBe(true);
    const net = structuredClone(S().network);
    net.devices[d].config.features = { ...net.devices[d].config.features, dnsRecords: { "web.lab": "10.0.0.80" } };
    const sim = new Simulation(net);
    expect(sim.runDnsResolve(a, "web.lab", "10.0.0.53")).toMatchObject({ ok: true, address: "10.0.0.80" });
    const [q, r] = ["query", "response"].map((k) => sim.events.find((e) => e.type === "FRAME_SENT" && e.frame?.dns?.kind === k)!.frame!);
    const qname = [3, 119, 101, 98, 3, 108, 97, 98, 0];
    expect(udpData(q).slice(2)).toEqual([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...qname, 0, 1, 0, 1]);
    expect(udpData(r).slice(0, 2)).toEqual(udpData(q).slice(0, 2));
    expect(udpData(r).slice(-4)).toEqual([10, 0, 0, 80]);
    expect(sim.runDnsResolve(a, "nosuch.lab", "10.0.0.53")).toMatchObject({ ok: false, reason: "nxdomain" });
  });

  it("24. DHCP and NTP messages are real bytes", () => {
    const a = S().addDevice("pc"), d = S().addDevice("dhcp-server"), sw = shellSwitch();
    S().setInterfaceIp(d, `${d}-if0`, "10.0.0.67", 24);
    cable(a, sw, 0);
    cable(d, sw, 1);
    const sim = new Simulation(structuredClone(S().network));
    sim.runDhcp(a, `${a}-if0`);
    const dhcp = sim.events.filter((e) => e.type === "FRAME_SENT" && e.frame?.dhcp && e.deviceId !== sw).map((e) => e.frame!);
    const bytes = dhcp.map(udpData);
    expect(bytes.map((b) => b[0])).toEqual([1, 2, 1, 2]); // BOOTREQUEST / BOOTREPLY
    for (const b of bytes) expect(b.slice(236, 241)).toEqual([0x63, 0x82, 0x53, 0x63, 53]); // magic cookie, option 53
    expect(bytes.map((b) => b[242])).toEqual([1, 2, 3, 5]); // DISCOVER OFFER REQUEST ACK
    expect(bytes[3].slice(16, 20).join(".")).toBe(dhcp[3].dhcp!.yourIp);
    expect(new Set(bytes.map((b) => b.slice(4, 8).join())).size).toBe(1); // one transaction
  });

  it("25. OSPF does not pass ExStart when the MTUs of a link differ, unless mtu-ignore is set", () => {
    vi.useFakeTimers();
    try {
      S().loadFeatureLab("ospf");
      const id = (n: string) => Object.values(S().network.devices).find((x) => x.name === n)!.id;
      const s1 = id("S1");
      const far = S().network.connections.map((c) => [c.a, c.b]).map(([x, y]) => (x.deviceId === s1 ? x : y.deviceId === s1 ? y : null)).filter(Boolean)[0]!;
      const name = dev(s1).interfaces.find((i) => i.id === far.interfaceId)!.name;
      S().runCliScript(s1, ["configure terminal", `interface ${name}`, "mtu 2000", "end"]);
      const go = (ms: number) => { for (let t = 0; t < ms; t += 1000) { vi.advanceTimersByTime(1000); S().controlTick(); } };
      go(40_000);
      const states = () => ospfRuntime(dev(s1))!.oifs.find((o) => o.name === name)!.nbrs.map((n) => n.state);
      expect(states()).toEqual(["ExStart"]);
      S().runCliScript(s1, ["configure terminal", `interface ${name}`, "ip ospf mtu-ignore", "end"]);
      go(60_000);
      expect(states()).toEqual(["Full"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("26. TCP sends a lost segment again (the rest is mandatory test 25)", () => {
    const { a, b, sw } = routed("server");
    const sim = new Simulation(structuredClone(S().network));
    let lose = 1;
    registerDataPlaneHook({ id: "test-loss", portIngress: (_c, d, _i, f) => !(d.id === sw && f.tcp?.flags.join() === "SYN,ACK" && lose-- > 0) });
    try {
      expect(tcpConnect(sim, sim.state.devices[a], "10.0.20.1", 80)).toMatchObject({ ok: true });
    } finally {
      registerDataPlaneHook({ id: "test-loss" });
    }
    const synAcks = sim.events.filter((e) => e.type === "FRAME_SENT" && e.deviceId === b && e.frame?.tcp?.flags.join() === "SYN,ACK");
    expect(synAcks.length).toBeGreaterThan(1);
    expect(new Set(synAcks.map((e) => e.frame!.tcp!.seq)).size).toBe(1);
  });

  it("27. show vlan brief has the columns of sonic-utilities and the address of the SVI", () => {
    const sw = shellSwitch("sudo config vlan add 10", "sudo config vlan member add -u 10 Ethernet0", "sudo config vlan member add 10 Ethernet1", "sudo config interface ip add Vlan10 10.0.10.254/24");
    const t = run(sw, "show vlan brief").split("\n");
    expect(t[1]).toMatch(/VLAN ID.*IP Address.*Ports.*Port Tagging.*Proxy ARP.*Static Anycast Gateway/);
    expect(t[3]).toMatch(/\| +10 \| 10\.0\.10\.254\/24 \| Ethernet0 +\| untagged +\| disabled/);
    expect(t[4]).toMatch(/Ethernet1 +\| tagged/);
  });

  it("28. proxy ARP answers for hosts the switch can route to, when it is enabled", () => {
    const a = pc("10.0.10.1"), b = pc("10.0.20.1", "10.0.20.254");
    S().setInterfaceIp(a, `${a}-if0`, "10.0.10.1", 16); // takes the other subnet for its own link
    const sw = shellSwitch("sudo config interface ip add Ethernet0 10.0.10.254/24", "sudo config interface ip add Ethernet1 10.0.20.254/24");
    cable(a, sw, 0);
    cable(b, sw, 1);
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/0 received/);
    expect(run(sw, "sudo config interface ip proxy-arp Ethernet0 enabled")).toBe("Proxy ARP enabled on Ethernet0 saved to ConfigDB");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/1 received/);
    expect(dev(a).arpTable).toMatchObject([{ ip: "10.0.20.1", mac: dev(sw).interfaces.find((i) => i.name === "Ethernet0")!.mac }]);
    expect(run(sw, "sonic-db-cli CONFIG_DB HGET 'INTERFACE|Ethernet0' proxy_arp")).toBe("enabled");
    run(a, "ip neigh flush all");
    expect(run(a, "ping -c 1 10.0.30.1")).not.toMatch(/1 received/); // no route: no answer
  });

  it("29. proxy ARP on a VLAN: hosts of the VLAN talk through the switch, which stops flooding", () => {
    const [a, b, c] = [pc("10.0.10.1"), pc("10.0.10.2"), pc("10.0.10.3")];
    const sw = shellSwitch("sudo config vlan add 10", ...[0, 1, 2].map((n) => `sudo config vlan member add -u 10 Ethernet${n}`), "sudo config interface ip add Vlan10 10.0.10.254/24");
    [a, b, c].forEach((h, n) => cable(h, sw, n));
    expect(run(sw, "sudo config vlan proxy_arp 10 enabled")).toContain("Proxy ARP setting saved to ConfigDB");
    expect(run(sw, "show vlan brief")).toMatch(/untagged +\| enabled/);
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(/1 received/);
    expect(dev(a).arpTable[0].mac).toBe(dev(sw).interfaces.find((i) => i.name === "Vlan10")!.mac);
    expect(S().events.some((e) => e.type === "FRAME_FLOODED" && e.frame?.ethernet.srcMac === dev(a).interfaces[0].mac && /Ethernet/.test(e.message.split("→")[1] ?? ""))).toBe(false);
  });

  it("30. tcpdump prints ICMP errors, fragments and the -v IP header as the real tool does", () => {
    const { a, b, sw } = routed();
    const lines = (from: string, opts = {}) => S().events.filter((e) => e.type === "FRAME_SENT" && e.deviceId === from).map((e) => formatPacket(e.frame!, opts).join("\n"));
    run(a, "ping -c 1 172.16.0.1");
    expect(lines(sw).join("\n")).toMatch(/IP 10\.0\.10\.254 > 10\.0\.10\.1: ICMP net 172\.16\.0\.1 unreachable, length 36/);
    run(a, "nc -zuv 10.0.20.1 33434");
    expect(lines(b).join("\n")).toMatch(/ICMP 10\.0\.20\.1 udp port 33\d+ unreachable, length 36/);
    run(a, "ping -c 1 -s 3000 10.0.20.1");
    const big = lines(a);
    expect(big[0]).toMatch(/ICMP echo request, id \d+, seq 1, length 1480$/);
    expect(big[1]).toMatch(/IP 10\.0\.10\.1 > 10\.0\.20\.1: ip-proto-1$/);
    expect(lines(a, { verbose: true })[1]).toMatch(/^IP \(tos 0x0, ttl 64, id \d+, offset 1480, flags \[\+\], proto ICMP \(1\), length 1500\)\n {4}10\.0\.10\.1 > /);
    run(sw, "sudo config interface mtu Ethernet1 1400");
    run(a, "ping -c 1 -M do -s 1450 10.0.20.1");
    expect(lines(sw).join("\n")).toMatch(/ICMP 10\.0\.20\.1 unreachable - need to frag \(mtu 1400\), length 36/);
  });

  it("31. a capture can be saved as a PCAP file", () => {
    const { a } = routed();
    run(a, "ping -c 1 10.0.20.1");
    const recs = S().captures;
    const { bytes, skipped } = toPcap(recs);
    const v = new DataView(bytes.buffer);
    expect([v.getUint32(0, true), v.getUint16(4, true), v.getUint16(6, true), v.getUint32(20, true)]).toEqual([0xa1b2c3d4, 2, 4, 1]);
    expect(skipped).toBe(0);
    let at = 24, n = 0;
    for (; at < bytes.length; n++) {
      const len = v.getUint32(at + 8, true);
      expect(Array.from(bytes.slice(at + 16, at + 16 + len))).toEqual(Array.from(frameToBytes(recs[n].frame)));
      expect(v.getUint32(at, true)).toBe(Math.floor(recs[n].timeMs / 1000));
      at += 16 + len;
    }
    expect([at, n]).toEqual([bytes.length, recs.length]);
  });

  it("32. NAT rewrites the packet quoted in an ICMP error, so the inside host recognises it", () => {
    vi.useFakeTimers();
    try {
      S().loadFeatureLab("l3-services");
      for (let t = 0; t < 6; t++) { vi.advanceTimersByTime(1000); S().controlTick(); }
      const id = (n: string) => Object.values(S().network.devices).find((x) => x.name === n)!.id;
      run(id("H1"), "nc -zuv 203.0.113.10 33434");
      const quoted = S().events.filter((e) => e.type === "FRAME_RECEIVED" && e.deviceId === id("H1") && e.frame?.icmp?.type === "dest-unreachable").map((e) => e.frame!.icmp!);
      expect(quoted).toHaveLength(1);
      expect(quoted[0].original!.srcIp).toBe("192.168.1.10");
      expect(quoted[0].originalBytes!.slice(12, 16)).toEqual([192, 168, 1, 10]);
      expect(inetChecksum(quoted[0].originalBytes!.slice(0, 20))).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("33. config interface ip add takes IPv6 addresses too, as in SONiC", () => {
    const sw = shellSwitch();
    expect(run(sw, "sudo config interface ip add Ethernet0 2001:db8::1/64")).not.toMatch(/Usage|rror/);
    expect(port(sw, "Ethernet0").ipv6.map((x) => x.address)).toContain("2001:db8::1");
    expect(run(sw, "sudo config interface ip remove Ethernet0 2001:db8::1/64")).not.toMatch(/Usage|rror|unknown/);
    expect(port(sw, "Ethernet0").ipv6.map((x) => x.address)).not.toContain("2001:db8::1");
  });

  it("34. sFlow samples iperf3 traffic at the configured rate, with the headers of the stream", () => {
    vi.useFakeTimers();
    try {
      S().loadFeatureLab("lan");
      const id = (n: string) => Object.values(S().network.devices).find((x) => x.name === n)!.id;
      S().runCliScript(id("SW1"), ["configure terminal", "sflow enable", "sflow collector 10.0.50.10 6343", "interface Ethernet 0", "sflow sampling-rate 256", "end"]);
      run(id("SRV"), "iperf3 -s");
      run(id("H1"), "iperf3 -c 10.0.50.10 -u -b 100M -t 5 -S 184");
      for (let t = 0; t < 100; t++) { vi.advanceTimersByTime(100); S().controlTick(); if (t % 10 === 0) S().sflowTick(); }
      const flows = peekCollector(dev(id("SRV")))!.recent.flatMap((d) => decodeDatagram(d.bytes).samples).flatMap((x) => (x.kind === "flow" && x.dsIndex === 1 ? [x] : []));
      const sentPkts = port(id("SW1"), "Ethernet0").statistics.rxFrames;
      expect(sentPkts).toBeGreaterThan(40_000);
      expect((flows.length * 256) / sentPkts).toBeGreaterThan(0.6);
      expect((flows.length * 256) / sentPkts).toBeLessThan(1.4);
      const h = flows[0].header!;
      expect(Array.from(h.bytes.slice(26, 34))).toEqual([10, 0, 10, 11, 10, 0, 50, 10]);
      expect([h.bytes[15], h.bytes[23], (h.bytes[36] << 8) | h.bytes[37]]).toEqual([184, 17, 5201]);
      expect((h.bytes[16] << 8) | h.bytes[17]).toBe(h.frameLength - 18); // IP length = frame - Ethernet - FCS
    } finally {
      vi.useRealTimers();
    }
  });

  it("35. a router keeps the DSCP of the packets it forwards", () => {
    const { a, b, sw } = routed();
    run(a, "ping -c 1 10.0.20.1");
    const sim = new Simulation(structuredClone(S().network));
    const f = buildFrame(
      { srcMac: port(a, "eth0").mac, dstMac: port(sw, "Ethernet0").mac, etherType: "IPv4", payloadBytes: 128, summary: "EF" },
      { ipv4: { srcIp: "10.0.10.1", dstIp: "10.0.20.1", ttl: 64, protocol: "UDP", identification: 1, dscp: 46 }, udp: { srcPort: 4000, dstPort: 4001, length: 108 } },
    );
    sim.transmit(a, `${a}-if0`, f);
    const arrived = sim.events.find((e) => e.type === "FRAME_RECEIVED" && e.deviceId === b && e.frame?.udp?.dstPort === 4001)!.frame!;
    expect(arrived.ipv4!.dscp).toBe(46);
    expect(frameToBytes(arrived)[15]).toBe(46 << 2);
  });

  it("36. a configuration command that nothing in the simulator acts on says so", () => {
    const sw = S().addDevice("switch");
    const typed = (c: string) => run(sw, c);
    typed("configure terminal");
    expect(typed("ntp trusted-key 5")).toMatch(/\(simulator\) saved, but not simulated/);
    expect(typed("spanning-tree mode mst")).toMatch(/\(simulator\) saved, but MSTP is not simulated/);
    expect(typed("router isis 1")).toMatch(/Invalid input detected/); // not in the device's KLISH at all
    typed("interface Ethernet 0");
    for (const c of ["dot1x pae authenticator", "fec rs", "ip unnumbered Loopback 0"]) expect(typed(c), c).toMatch(/not simulated/);
    expect(typed("ip ospf mtu-ignore")).toBe(""); // the OSPF daemon reads this one
    expect(typed("no fec")).toBe("");
  });
});
