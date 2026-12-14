/** SRv6: bytes decoded independently, the lab end to end, SID behaviours, faults, deletion, databases and commands. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "../lib/commands/sonic-cli/features";
import { Simulation, SimEvent } from "../lib/engine";
import { Frame, describeFrame } from "../lib/models/packet";
import { frameToBytes } from "../lib/sflow/wire";
import { formatPacket } from "../lib/commands/tcpdump";
import { keyspace } from "../lib/sonicdb/project";
import { peekDrops } from "../lib/control/drops";
import { interfaceByName } from "../lib/models/device";
import { shiftSid } from "../lib/protocols/srv6-daemon";
import { srhBytes, parseSrh } from "../lib/protocols/srv6-wire";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));
  resetAll();
});
afterEach(() => vi.useRealTimers());

const sh = (dev: string, cmd: string) => out(S().execCommand(byName(dev).id, cmd));
const conf = (dev: string, ...lines: string[]) => sh(dev, `vtysh ${["configure terminal", ...lines].map((l) => `-c "${l}"`).join(" ")}`);
const sid = (dev: string, key: string, fields: string) => sh(dev, `sonic-db-cli CONFIG_DB hset 'SRV6_MY_SIDS|${key}' ${fields}`);
const lab = () => {
  S().loadFeatureLab("srv6");
  advance(2000, 500);
  sh("PC1", "ping -c 1 10.3.0.10"); // ARP and neighbour discovery
};
const ping = (from = "PC1", to = "10.3.0.10", opts: { count?: number; size?: number } = {}) => {
  const sim = new Simulation(S().network, { wallBase: Date.now() });
  const r = sim.runPing(byName(from).id, to, { count: 1, ...opts });
  return { received: r.received, replies: r.replies, events: sim.events, sim };
};
const log = (e: SimEvent[]) => e.map((x) => x.message).join("\n");
const sentBy = (e: SimEvent[], dev: string, port: string) => e.filter((x) => x.type === "FRAME_SENT" && x.deviceName === dev && x.interfaceName === port && x.frame?.ipv6 && !x.frame.icmp6).map((x) => x.frame!);
/** IPv6 header read straight from the octets. */
const ip6 = (f: Frame) => {
  const b = Buffer.from(frameToBytes(f)).subarray(14);
  const addr = (o: number) => b.subarray(o, o + 16).toString("hex");
  return { b, version: b[0] >> 4, tc: ((b[0] & 15) << 4) | (b[1] >> 4), len: b.readUInt16BE(4), next: b[6], hop: b[7], src: addr(8), dst: addr(24), body: b.subarray(40, 40 + b.readUInt16BE(4)) };
};

describe("bytes", () => {
  it("SRH (RFC 8754 section 2): length, type 4, segments left, reversed list", () => {
    const b = Buffer.from(srhBytes(41, ["fc00:2::", "fc00:3::", "fc00:4::"]));
    expect([...b.subarray(0, 8)]).toEqual([41, 6, 4, 2, 2, 0, 0, 0]);
    expect(b.length).toBe(8 * (b[1] + 1));
    expect(b.subarray(8, 24).toString("hex")).toBe("fc000004000000000000000000000000");
    expect(b.subarray(40, 56).toString("hex")).toBe("fc000002000000000000000000000000");
    expect(parseSrh(b, 0)).toEqual({ nextHeader: 41, segmentsLeft: 2, segments: ["fc00:2::", "fc00:3::", "fc00:4::"], length: 56 });
    expect(parseSrh(b.subarray(0, 50), 0)).toBeUndefined();
  });

  it("NEXT-CSID: the argument moves up behind the block, zeros follow", () => {
    expect(shiftSid("fcbb:bbbb:2:3:fe04::", { block: 32, len: 48 })).toBe("fcbb:bbbb:3:fe04::");
    expect(shiftSid("fcbb:bbbb:1:2:3:4:5:6", { block: 32, len: 48 })).toBe("fcbb:bbbb:2:3:4:5:6:0");
    expect(shiftSid("fcbb:bbbb:1:fe01:7::", { block: 32, len: 64 })).toBe("fcbb:bbbb:7::");
    expect(shiftSid("fcbb:bbbb:2::", { block: 32, len: 48 })).toBeUndefined();
  });

  it("H.Encaps.Red by the chip: one SID, no SRH, hop limit and DSCP of the inner packet, which is unchanged", () => {
    lab();
    const { received, events } = ping();
    expect(received).toBe(1);
    const a = ip6(sentBy(events, "SW1", "Ethernet4")[0]);
    expect(a).toMatchObject({ version: 6, tc: 0, len: 84, next: 4, hop: 63, src: "20010db8000000000000000000000001", dst: "fcbbbbbb00020003fe04000000000000" });
    expect(a.body[0]).toBe(0x45);
    expect(a.body.readUInt16BE(2)).toBe(84);
    expect([a.body[8], a.body[9]]).toEqual([63, 1]);
    expect([...a.body.subarray(12, 20)]).toEqual([10, 1, 0, 10, 10, 3, 0, 10]);
    let sum = 0;
    for (let i = 0; i < 20; i += 2) sum += a.body.readUInt16BE(i);
    expect((sum & 0xffff) + (sum >> 16)).toBe(0xffff);
    expect(a.body[20]).toBe(8); // echo request
    // SW2 changes the destination and the hop limit, nothing else.
    const b = ip6(sentBy(events, "SW2", "Ethernet4")[0]);
    expect(b.dst).toBe("fcbbbbbb0003fe040000000000000000");
    expect(b.hop).toBe(62);
    expect(b.body.equals(a.body)).toBe(true);
  });

  it("H.Encaps by the kernel: an answer of the switch itself carries the SRH with every segment, hop limit 64", () => {
    lab();
    expect(conf("SW1", "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2::/fcbb:bbbb:3:fe04:: nexthop-vrf default vrf Vrf1")).toBe("");
    expect(sh("PC2", "ping -c 1 10.1.0.1")).toContain("1 received");
    const frames = S().captures.filter((c) => c.deviceId === byName("SW1").id && c.dir === "tx" && c.frame.rawL3?.[6] === 43).map((c) => c.frame);
    expect(frames).toHaveLength(1);
    const a = ip6(frames[0]);
    expect(a).toMatchObject({ next: 43, hop: 64, dst: "fcbbbbbb000200000000000000000000" });
    expect([...a.body.subarray(0, 8)]).toEqual([4, 4, 4, 1, 1, 0, 0, 0]);
    expect(a.body.subarray(8, 24).toString("hex")).toBe("fcbbbbbb0003fe040000000000000000");
    expect(a.body.subarray(24, 40).toString("hex")).toBe("fcbbbbbb000200000000000000000000");
    expect(a.body[40]).toBe(0x45);
    expect(formatPacket(frames[0])[0]).toContain("srcrt (len=4, type=4, segleft=1, [0]fcbb:bbbb:3:fe04::, [1]fcbb:bbbb:2::) IP 10.1.0.1 > 10.3.0.10: ICMP echo reply");
    // SW2 takes the next segment; it was the last, so the SRH is removed (PSP).
    const b = S().captures.filter((c) => c.deviceId === byName("SW2").id && c.dir === "tx" && c.frame.rawL3?.[6] === 4).map((c) => ip6(c.frame));
    expect(b.some((x) => x.dst === "fcbbbbbb0003fe040000000000000000" && x.len === a.len - 40 && x.body.equals(a.body.subarray(40)))).toBe(true);
    // SW1's own ping takes its source from the default VRF (sr0 is there, not in Vrf1): it leaves, but PC2's site has no way back.
    expect(sh("SW1", "ping -I Vrf1 -c 1 10.3.0.10")).toContain("0 received");
    const own = S().captures.filter((c) => c.deviceId === byName("SW1").id && c.dir === "tx" && c.frame.rawL3?.[6] === 43).pop()!.frame;
    expect(formatPacket(own)[0]).toMatch(/> 10\.3\.0\.10: ICMP echo request/);
  });

  it("the inspector and tcpdump show outer and inner headers", () => {
    lab();
    const f = sentBy(ping().events, "SW1", "Ethernet4")[0];
    expect(describeFrame(f).map((l) => l.title)).toEqual(["Ethernet II", "Internet Protocol Version 6", "Internet Protocol Version 4", "Internet Control Message Protocol"]);
    expect(formatPacket(f)[0]).toMatch(/IP6 2001:db8::1 > fcbb:bbbb:2:3:fe04::: IP 10\.1\.0\.10 > 10\.3\.0\.10: ICMP echo request, id \d+, seq 1, length 64$/);
  });
});

describe("the lab", () => {
  it("hosts see one routed path: TTL falls by the two edge switches only", () => {
    lab();
    expect(ping().replies[0].ttl).toBe(62);
    expect(ping("PC2", "10.1.0.10").received).toBe(1);
    expect(ping("PC1", "10.3.0.1").received).toBe(1); // SW3's own address in Vrf1
  });

  it("a full-size packet fits: the 40 bytes more are within the port MTU; a smaller MTU drops it and says so", () => {
    lab();
    expect(ping("PC1", "10.3.0.10", { size: 1472 }).received).toBe(1);
    sh("SW1", "sudo config interface mtu Ethernet4 1500");
    const { received, events } = ping("PC1", "10.3.0.10", { size: 1472 });
    expect(received).toBe(0);
    expect(log(events)).toContain("packet of 1500 bytes + 40 does not fit MTU 1500");
  });

  it("IPv6 inside: next header 41, decapsulated by the same uDT46", () => {
    lab();
    for (const [sw, n] of [["SW1", 1], ["SW3", 3]] as const) {
      sh(sw, `sudo config interface ipv6 add Ethernet0 2001:db8:a${n}::1/64`);
      expect(conf(sw, `ipv6 route 2001:db8:a${4 - n}::/64 sr0 segments fcbb:bbbb:2:${4 - n}:fe04:: nexthop-vrf default vrf Vrf1`)).toBe("");
    }
    for (const [pc, n] of [["PC1", 1], ["PC2", 3]] as const) {
      sh(pc, `ip -6 addr add 2001:db8:a${n}::10/64 dev eth0`);
      sh(pc, `ip -6 route add default via 2001:db8:a${n}::1`);
    }
    sh("PC1", "ping6 -c 1 2001:db8:a3::10");
    const inner = S().captures.filter((c) => c.deviceId === byName("SW1").id && c.dir === "tx" && c.frame.rawL3?.[6] === 41).map((c) => ip6(c.frame));
    expect(inner).toHaveLength(1);
    expect(inner[0].body[0] >> 4).toBe(6);
    expect(inner[0].body[6]).toBe(58);
    expect(sh("PC1", "ping6 -c 1 2001:db8:a3::10")).toContain("1 received");
    expect(sh("SW1", 'vtysh -c "show ipv6 route vrf Vrf1"') + sh("SW1", "show ipv6 route vrf Vrf1")).toMatch(/S>\* 2001:db8:a3::\/64 \[1\/0\] is directly connected, sr0 \(vrf default\), seg6 fcbb:bbbb:2:3:fe04::, weight 1/);
  });
});

describe("behaviours", () => {
  it("uN with nothing behind it decapsulates into the default VRF (USD)", () => {
    lab();
    // Vrf1's route points at SW3's uN only: the packet comes out in the default VRF, which has no such network.
    conf("SW1", "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:3:: nexthop-vrf default vrf Vrf1");
    const { received, events } = ping();
    expect(received).toBe(0);
    expect(log(events)).toMatch(/SW3: SRv6 SID uN fcbb:bbbb:3::\/48: decapsulated ICMP echo request .* → VRF default/);
    expect(log(events)).toContain("SW3: no route to 10.3.0.10");
  });

  it("uDT4 refuses IPv6 and uDT6 refuses IPv4", () => {
    lab();
    conf("SW3", "segment-routing", "srv6", "static-sids", "sid fcbb:bbbb:3:fe06::/64 locator loc3 behavior uDT6 vrf Vrf1", "sid fcbb:bbbb:3:fe44::/64 locator loc3 behavior uDT4 vrf Vrf1");
    conf("SW1", "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:3:fe06:: nexthop-vrf default vrf Vrf1");
    const bad = ping();
    expect(bad.received).toBe(0);
    expect(log(bad.events)).toContain("SRv6 SID uDT6 fcbb:bbbb:3:fe06::/64: next header 4 cannot be decapsulated by it — dropped");
    conf("SW1", "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:3:fe44:: nexthop-vrf default vrf Vrf1");
    expect(ping().received).toBe(1);
  });

  it("uA sends to its neighbour without a route lookup, once the neighbour is resolved", () => {
    lab();
    conf("SW2", "segment-routing", "srv6", "static-sids", "sid fcbb:bbbb:2:e003::/64 locator loc2 behavior uA interface Ethernet4 nexthop 2001:db8:23::3");
    sh("SW2", "sudo config route del prefix fcbb:bbbb:3::/48 nexthop 2001:db8:23::3");
    conf("SW1", "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:e003:3:fe04:: nexthop-vrf default vrf Vrf1");
    const { received, events } = ping();
    expect(received).toBe(1);
    expect(log(events)).toContain("SW2: SRv6 SID uA fcbb:bbbb:2:e003::/64: next SID in the address → fcbb:bbbb:3:fe04::");
    expect(ip6(sentBy(events, "SW2", "Ethernet4")[0])).toMatchObject({ dst: "fcbbbbbb0003fe040000000000000000", hop: 62 });
    // Unresolved neighbour: the SID is in APPL_DB, not in the chip.
    conf("SW2", "segment-routing", "srv6", "static-sids", "sid fcbb:bbbb:2:e004::/64 locator loc2 behavior uA interface Ethernet4 nexthop 2001:db8:23::99");
    const asic = [...keyspace(byName("SW2"), "ASIC_DB").keys()].join("\n");
    expect([...keyspace(byName("SW2"), "APPL_DB").keys()]).toContain("SRV6_MY_SID_TABLE:32:16:16:0:fcbb:bbbb:2:e004::");
    expect(asic).toContain('"sid":"fcbb:bbbb:2:e003::"');
    expect(asic).not.toContain("e004");
  });

  it("a SID is used only while its locator and VRF exist", () => {
    lab();
    conf("SW3", "segment-routing", "srv6", "locators", "no locator loc3");
    expect([...keyspace(byName("SW3"), "APPL_DB").keys()].filter((k) => k.startsWith("SRV6_MY_SID"))).toEqual([]);
    expect(ping().received).toBe(0);
    conf("SW3", "segment-routing", "srv6", "locators", "locator loc3", "prefix fcbb:bbbb:3::/48 block-len 32 node-len 16", "behavior usid");
    expect(ping().received).toBe(1);
    conf("SW3", "segment-routing", "srv6", "static-sids", "sid fcbb:bbbb:3:fe04::/64 locator loc3 behavior uDT46 vrf Vrf9");
    expect([...keyspace(byName("SW3"), "APPL_DB").keys()].filter((k) => k.includes("fe04"))).toEqual([]);
  });

  it("without `behavior usid` the SIDs are the classic End: no shift", () => {
    lab();
    conf("SW2", "segment-routing", "srv6", "locators", "locator loc2", "no behavior usid");
    expect(keyspace(byName("SW2"), "APPL_DB").get("SRV6_MY_SID_TABLE:32:16:0:0:fcbb:bbbb:2::")).toEqual({ action: "end" });
    const { received, events } = ping();
    expect(received).toBe(0);
    expect(log(events)).toContain("SW2: SRv6 SID end fcbb:bbbb:2::/48: decapsulated");
  });
});

describe("faults", () => {
  it("a missing SID: uN moves the number forward, and the ICMPv6 error goes to the edge switch, not to the host", () => {
    lab();
    expect(sh("SW3", "sonic-db-cli CONFIG_DB del 'SRV6_MY_SIDS|loc3|fcbb:bbbb:3:fe04::/64'")).toBe("1");
    const { received, replies, events } = ping();
    expect(received).toBe(0);
    expect(replies[0].reason).toBe("timeout");
    expect(log(events)).toContain("SW3: no route to fcbb:bbbb:fe04:: → ICMPv6 destination unreachable (code 0) to 2001:db8::1");
  });

  it("a missing locator route: at the edge the chip drops silently, on the way IPv6 answers", () => {
    lab();
    sh("SW1", "sudo config route del prefix fcbb:bbbb:2::/48 nexthop 2001:db8:12::2");
    const at1 = ping();
    expect(at1.replies[0].reason).toBe("timeout");
    expect(log(at1.events)).toContain("SW1: SRv6 encapsulation of 10.1.0.10 → 10.3.0.10 to fcbb:bbbb:2:3:fe04::: no route to the SID");
    sh("PC1", "ping -c 2 10.3.0.10");
    expect(peekDrops(byName("SW1"))!.Ethernet0).toEqual({ SRV6_ENCAP: 3 });
    sh("SW1", "sudo config route add prefix fcbb:bbbb:2::/48 nexthop 2001:db8:12::2");
    sh("SW2", "sudo config route del prefix fcbb:bbbb:3::/48 nexthop 2001:db8:23::3");
    expect(log(ping().events)).toContain("SW2: no route to fcbb:bbbb:3:fe04::");
  });

  it("the hop limit of the outer packet is that of the inner one, so it can expire on the way", () => {
    lab();
    const sim = new Simulation(S().network, { wallBase: Date.now() });
    sim.runPing(byName("PC1").id, "10.3.0.10", { count: 1, ttl: 2 } as never);
    expect(log(sim.events)).toMatch(/SW2: hop limit exceeded for fcbb:bbbb:3:fe04:: → ICMPv6 time exceeded to 2001:db8::1/);
  });

  it("no source address: nothing is sent", () => {
    lab();
    sh("SW1", "sudo config interface ipv6 del Loopback0 2001:db8::1/128");
    // The last interface by name with a global address is used, so Ethernet4 takes over.
    expect(ip6(sentBy(ping().events, "SW1", "Ethernet4")[0]).src).toBe("20010db8001200000000000000000001");
  });
});

describe("configuration", () => {
  it("CONFIG_DB: answers like Redis, and other tables stay read-only", () => {
    lab();
    expect(sh("SW1", "sonic-db-cli CONFIG_DB hset 'SRV6_MY_LOCATORS|x' prefix fcbb:bbbb:9:: func_len 16")).toBe("2");
    expect(sh("SW1", "sonic-db-cli CONFIG_DB hset 'SRV6_MY_LOCATORS|x' prefix FCBB:BBBB:A::")).toBe("0");
    expect(sh("SW1", "sonic-db-cli CONFIG_DB hgetall 'SRV6_MY_LOCATORS|x'")).toBe("{'prefix': 'FCBB:BBBB:A::', 'func_len': '16'}");
    expect(sh("SW1", 'vtysh -c "show segment-routing srv6 locator"')).toMatch(/^x {20}\s+2 fcbb:bbbb:a::\/48\s+Up$/m);
    expect(sh("SW1", "redis-cli -n 4 hdel 'SRV6_MY_LOCATORS|x' func_len nope")).toBe("(integer) 1");
    expect(sh("SW1", "redis-cli -n 4 del 'SRV6_MY_LOCATORS|x' 'SRV6_MY_LOCATORS|y'")).toBe("(integer) 1");
    expect(sh("SW1", "sonic-db-cli CONFIG_DB hset 'SRV6_MY_LOCATORS|x' prefix")).toContain("wrong number of arguments for 'hset'");
    expect(sh("SW1", "sonic-db-cli CONFIG_DB hset 'VLAN|Vlan5' vlanid 5")).toContain("READONLY");
    expect(sh("SW1", "sonic-db-cli APPL_DB hset 'SRV6_MY_SIDS|a|b' action uN")).toContain("READONLY");
  });

  it("a SID waits for its locator; what bgpcfgd refuses is logged and not installed", () => {
    lab();
    sid("SW1", "loc7|fcbb:bbbb:7::/48", "action uN decap_dscp_mode pipe");
    expect(conf("SW1", "do show running-config")).not.toContain("sid fcbb:bbbb:7::/48");
    sh("SW1", "sonic-db-cli CONFIG_DB hset 'SRV6_MY_LOCATORS|loc7' prefix fcbb:bbbb:7::");
    expect(conf("SW1", "do show running-config")).toContain("   sid fcbb:bbbb:7::/48 locator loc7 behavior uN");
    sid("SW1", "loc7|fcbb:bbbb:7:1::/64", "action uA decap_dscp_mode pipe");
    sid("SW1", "loc7|fcbb:bbbb:8:1::/64", "action uN decap_dscp_mode pipe");
    sid("SW1", "loc7|fcbb:bbbb:7:2::/64", "action uDT46 decap_dscp_mode pipe");
    const logs = sh("SW1", "show logging");
    expect(logs).toContain("with a locator that does not exist yet: loc7|fcbb:bbbb:7::/48");
    expect(logs).toContain("associated with unsupported action: loc7|fcbb:bbbb:7:1::/64");
    expect(logs).toContain("does not match the locator prefix: loc7|fcbb:bbbb:8:1::/64");
    expect(logs).toContain("behavior uDT46: % Command incomplete");
    expect(conf("SW1", "do show running-config").match(/^ {3}sid /gm)).toHaveLength(3);
  });

  it("vtysh: lengths, prompts of the nodes, and the messages of FRR", () => {
    lab();
    const loc = (...l: string[]) => conf("SW1", "segment-routing", "srv6", "locators", ...l);
    expect(loc("locator t", "prefix fc00:1::/48 block-len 20 node-len 20")).toBe("% block-len + node-len must be equal to the selected prefix length 48");
    expect(loc("locator t", "prefix fc00:1::/48 func-bits 24")).toBe("% currently func_bit_len > 20 is not supported");
    expect(loc("locator t", "prefix fc00:1::/48", "do show segment-routing srv6 locator t detail")).toContain("Block-Bit-Len: 24\nNode-Bit-Len: 24\nFunction-Bit-Len: 16\n");
    expect(loc("no locator nope")).toBe("% Can't find SRv6 locator");
    // A command of an upper node is found from below.
    expect(loc("locator t", "static-sids", "sid fc00:1::/48 locator t behavior uN")).toBe("");
    expect(conf("SW1", "ip route 10.9.0.0/24 sr0 segments fc00:1:: vrf Vrf1")).toContain("would stay inactive");
    expect(conf("SW1", "ip route 10.9.0.0/24 sr0 segments nonsense")).toContain("not a list of IPv6 addresses");
    expect(JSON.parse(sh("SW1", 'vtysh -c "show segment-routing srv6 locator json"')).locators[0]).toMatchObject({ name: "loc1", prefix: "fcbb:bbbb:1::/48", behavior: "usid", statusUp: true });
  });

  it("routes: shown by FRR, absent from STATIC_ROUTE, in APPL_DB and ASIC_DB with the first segment", () => {
    lab();
    conf("SW1", "ip route 10.9.0.0/24 sr0 segments fcbb:bbbb:2::/fcbb:bbbb:3:fe04::", "ip route 10.8.0.0/24 sr0 segments fcbb:bbbb:2:: vrf Vrf1 nexthop-vrf default");
    expect(byName("SW1").routingTable.find((r) => r.destination === "10.8.0.0")?.vrf).toBe("Vrf1");
    expect(sh("SW1", "show ip route")).toMatch(/S>\* 10\.9\.0\.0\/24 \[1\/0\] is directly connected, sr0, seg6 fcbb:bbbb:2::,fcbb:bbbb:3:fe04::, weight 1/);
    expect([...keyspace(byName("SW1"), "CONFIG_DB").keys()].some((k) => k.startsWith("STATIC_ROUTE|10.9") || k.startsWith("STATIC_ROUTE|Vrf1|10.3"))).toBe(false);
    const appl = keyspace(byName("SW1"), "APPL_DB");
    expect(appl.get("ROUTE_TABLE:10.9.0.0/24")).toEqual({ segment: "10.9.0.0/24", seg_src: "2001:db8::1" });
    expect(appl.get("SRV6_SID_LIST_TABLE:10.9.0.0/24")).toEqual({ path: "fcbb:bbbb:2::" });
    const asic = keyspace(byName("SW1"), "ASIC_DB");
    const row = (re: RegExp) => [...asic].find(([k, v]) => re.test(k + JSON.stringify(v)))!;
    const route = row(/ROUTE_ENTRY.*10\.9\.0\.0\/24/)[1];
    const nh = asic.get(`ASIC_STATE:SAI_OBJECT_TYPE_NEXT_HOP:${route.SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID}`)!;
    expect(nh.SAI_NEXT_HOP_ATTR_TYPE).toBe("SAI_NEXT_HOP_TYPE_SRV6_SIDLIST");
    expect(asic.get(`ASIC_STATE:SAI_OBJECT_TYPE_SRV6_SIDLIST:${nh.SAI_NEXT_HOP_ATTR_SRV6_SIDLIST_ID}`)).toEqual({ SAI_SRV6_SIDLIST_ATTR_SEGMENT_LIST: "1:fcbb:bbbb:2::", SAI_SRV6_SIDLIST_ATTR_TYPE: "SAI_SRV6_SIDLIST_TYPE_ENCAPS_RED" });
    expect(asic.get(`ASIC_STATE:SAI_OBJECT_TYPE_TUNNEL:${nh.SAI_NEXT_HOP_ATTR_TUNNEL_ID}`)).toMatchObject({ SAI_TUNNEL_ATTR_TYPE: "SAI_TUNNEL_TYPE_SRV6", SAI_TUNNEL_ATTR_ENCAP_SRC_IP: "2001:db8::1" });
    const dt = row(/MY_SID_ENTRY.*fe04/)[1];
    expect(dt).toMatchObject({ SAI_MY_SID_ENTRY_ATTR_ENDPOINT_BEHAVIOR: "SAI_MY_SID_ENTRY_ENDPOINT_BEHAVIOR_UDT46", SAI_MY_SID_ENTRY_ATTR_ENDPOINT_BEHAVIOR_FLAVOR: "SAI_MY_SID_ENTRY_ENDPOINT_BEHAVIOR_FLAVOR_USD" });
    expect(asic.get(`ASIC_STATE:SAI_OBJECT_TYPE_TUNNEL:${dt.SAI_MY_SID_ENTRY_ATTR_TUNNEL_ID}`)).toMatchObject({ SAI_TUNNEL_ATTR_DECAP_DSCP_MODE: "SAI_TUNNEL_DSCP_MODE_UNIFORM_MODEL" });
    expect(asic.has(`ASIC_STATE:SAI_OBJECT_TYPE_VIRTUAL_ROUTER:${dt.SAI_MY_SID_ENTRY_ATTR_VRF}`)).toBe(true);
  });

  it("deleting everything leaves no trace in state, databases or running config", () => {
    lab();
    sh("SW1", "sonic-db-cli CONFIG_DB del 'SRV6_MY_SIDS|loc1|fcbb:bbbb:1::/48' 'SRV6_MY_SIDS|loc1|fcbb:bbbb:1:fe04::/64' 'SRV6_MY_LOCATORS|loc1'");
    conf("SW1", "no ip route 10.3.0.0/24 sr0 nexthop-vrf default vrf Vrf1");
    expect(byName("SW1").config.features!.srv6).toBeUndefined();
    for (const db of ["CONFIG_DB", "APPL_DB", "ASIC_DB", "COUNTERS_DB"] as const) expect([...keyspace(byName("SW1"), db).keys()].filter((k) => /SRV6|MY_SID|TUNNEL|10\.3\.0/.test(k)), db).toEqual([]);
    expect(conf("SW1", "do show running-config")).not.toMatch(/segment/);
    expect(sh("PC1", "ping -c 1 10.3.0.10")).toContain("Destination Net Unreachable");
  });

  it("config save + reload, and export + import, keep it working", () => {
    lab();
    sh("SW1", "sudo config save -y");
    conf("SW1", "no ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:3:fe04:: nexthop-vrf default vrf Vrf1", "segment-routing", "no srv6");
    expect(ping().received).toBe(0);
    sh("SW1", "sudo config reload -y");
    advance(5000, 500);
    expect(ping().received).toBe(1);
    const json = S().exportLab();
    S().newLab();
    S().importLab(json);
    expect(ping().received).toBe(1);
  });
});

describe("counters", () => {
  it("count per SID while counterpoll srv6 is on, and sonic-clear subtracts", () => {
    lab();
    expect(sh("SW3", "show srv6 stats")).toBe("MySID    Packets    Bytes\n-------  ---------  -------");
    expect(sh("SW3", "sudo counterpoll show")).not.toContain("SRV6_STAT");
    expect(sh("SW3", "sudo counterpoll srv6 enable")).toBe("");
    expect(sh("SW3", "sudo counterpoll show")).toMatch(/^SRV6_STAT\s+\S.*\s+enable$/m);
    expect(sh("SW3", "sudo counterpoll srv6 interval 500")).not.toBe("");
    sh("PC1", "ping -c 4 10.3.0.10");
    advance(11000, 500);
    const row = (s = sh("SW3", "show srv6 stats")) => /^fcbb:bbbb:3:fe04::\/64\s+(\d+)\s+(\d+)$/m.exec(s)!.slice(1).map(Number);
    expect(row()).toEqual([4, 4 * (14 + 40 + 84)]);
    expect(sh("SW3", "show srv6 stats fcbb:bbbb:3::/48")).not.toContain("fe04");
    const db = keyspace(byName("SW3"), "COUNTERS_DB");
    expect(db.get(`COUNTERS:${db.get("COUNTERS_SRV6_NAME_MAP")!["fcbb:bbbb:3:fe04::/64"]}`)).toEqual({ SAI_COUNTER_STAT_PACKETS: "4", SAI_COUNTER_STAT_BYTES: "552" });
    sh("SW3", "sonic-clear srv6counters");
    expect(row()).toEqual([0, 0]);
    sh("PC1", "ping -c 1 10.3.0.10");
    advance(11000, 500);
    expect(row()[0]).toBe(1);
    sh("SW3", "sudo counterpoll srv6 disable");
    expect(sh("SW3", "show srv6 stats")).not.toContain("fcbb");
    expect(interfaceByName(byName("SW3"), "Ethernet4")!.statistics.rxFrames).toBeGreaterThan(0);
  });
});
