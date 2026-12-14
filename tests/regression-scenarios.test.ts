/**
 * The mandatory end-to-end scenarios (AUDIT_REPORT.md): every one goes through the
 * store, as the UI does, and checks terminal output, packet headers, forwarding
 * decisions, the SONiC databases and the simulated hardware (port) state.
 * Multi-tab sync (15), full screen and responsive layout (18, 19) need a browser:
 * scripts/e2e-topology.mjs.
 */
import "../lib/commands/sonic-cli/features";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { projectTables } from "../lib/sonicdb/project";
import { DbName } from "../lib/sonicdb/schema";
import type { SimEvent } from "../lib/engine";
import { hopUsesCpu, packetHops } from "../lib/switch3d/model";

const S = () => useLabStore.getState();
const dev = (id: string) => S().network.devices[id];
const port = (id: string, name: string) => dev(id).interfaces.find((i) => i.name === name)!;
const run = (id: string, cmd: string) => S().execCommand(id, cmd).output.map((o) => o.text).join("\n");
const cfg = (id: string, ...lines: string[]) => S().runCliScript(id, ["configure terminal", ...lines, "end"]).map((o) => o.text);
const show = (id: string, cmd: string) => {
  S().runCliScript(id, [cmd]);
  return S().terminals[id].map((l) => l.text).join("\n");
};
const db = (id: string, name: DbName, table: string) => projectTables(dev(id), name)[table] ?? {};
const asic = (id: string, type: string) => Object.entries(db(id, "ASIC_DB", "ASIC_STATE")).filter(([k]) => k.startsWith(`SAI_OBJECT_TYPE_${type}:`));
const sent = (from: string, f: (e: SimEvent) => boolean = () => true) => S().events.filter((e) => e.type === "FRAME_SENT" && e.deviceId === from && f(e));
const echo = (e: SimEvent) => e.frame?.icmp?.type === "echo-request";
const OK = /1 received, 0% packet loss/;

function pc(ip: string, gw?: string): string {
  const id = S().addDevice("pc");
  S().setInterfaceIp(id, `${id}-if0`, ip, 24);
  if (gw) S().setDefaultGateway(id, gw);
  return id;
}
const sw = () => S().addDevice("switch", undefined, 4);
const cable = (a: string, ai: number, b: string, bi: number) => expect(S().connect(a, `${a}-if${ai}`, b, `${b}-if${bi}`).ok).toBe(true);

/** PC1 ─ Ethernet0 SW Ethernet1 ─ PC2 */
function lan(ip1 = "10.0.10.1", ip2 = "10.0.10.2", gw1?: string, gw2?: string) {
  const [a, b, s] = [pc(ip1, gw1), pc(ip2, gw2), sw()];
  cable(a, 0, s, 0);
  cable(b, 0, s, 1);
  return { a, b, s };
}

beforeEach(() => S().newLab());

describe("mandatory regression scenarios", () => {
  it("1. two PCs in the same VLAN: switched, TTL untouched", () => {
    const { a, b, s } = lan();
    expect(cfg(s, "interface Vlan 10", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "switchport access Vlan 10")).toEqual([]);
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(OK);
    const [atPc] = sent(a, echo);
    const [atSw] = sent(s, echo);
    expect(atSw.frame!.ipv4!.ttl).toBe(atPc.frame!.ipv4!.ttl); // layer 2 does not touch IP
    expect(atSw.frame!.ethernet).toEqual(atPc.frame!.ethernet);
    expect(dev(s).macTable.map((m) => [m.vlan, m.interfaceId]).sort()).toEqual([[10, `${s}-if0`], [10, `${s}-if1`]]);
    expect(Object.keys(db(s, "CONFIG_DB", "VLAN_MEMBER")).sort()).toEqual(["Vlan10|Ethernet0", "Vlan10|Ethernet1"]);
    expect(asic(s, "FDB_ENTRY")).toHaveLength(2);
    expect(port(s, "Ethernet1").statistics.txFrames).toBeGreaterThan(0);
    expect(dev(b).arpTable.some((e) => e.ip === "10.0.10.1")).toBe(true);
  });

  it("2. two PCs in different VLANs cannot talk without routing", () => {
    const { a, b, s } = lan();
    cfg(s, "interface Vlan 10", "exit", "interface Vlan 20", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "switchport access Vlan 20");
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(/100% packet loss/);
    expect(S().events.some((e) => e.deviceId === b)).toBe(false); // nothing leaks into VLAN 20
  });

  it("3. inter-VLAN routing over SVIs: MAC rewrite and TTL − 1", () => {
    const { a, b, s } = lan("10.0.10.1", "10.0.20.1", "10.0.10.254", "10.0.20.254");
    cfg(s, "interface Vlan 10", "exit", "interface Vlan 20", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "switchport access Vlan 20", "exit", "interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Vlan 20", "ip address 10.0.20.254/24");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    const [before] = sent(a, echo);
    const [after] = sent(s, echo);
    expect(after.frame!.ipv4!.ttl).toBe(before.frame!.ipv4!.ttl - 1);
    expect(after.frame!.ethernet.srcMac).not.toBe(before.frame!.ethernet.srcMac);
    expect(after.frame!.ethernet.dstMac).toBe(dev(b).interfaces[0].mac);
    expect([after.frame!.ipv4!.srcIp, after.frame!.ipv4!.dstIp]).toEqual(["10.0.10.1", "10.0.20.1"]);
    expect(Object.keys(db(s, "CONFIG_DB", "VLAN_INTERFACE"))).toEqual(expect.arrayContaining(["Vlan10|10.0.10.254/24", "Vlan20|10.0.20.254/24"]));
    expect(asic(s, "ROUTER_INTERFACE").length).toBeGreaterThanOrEqual(2);
    expect(asic(s, "NEIGHBOR_ENTRY").length).toBeGreaterThanOrEqual(2);
  });

  it("4. routed physical interfaces", () => {
    const { a, s } = lan("10.0.10.1", "10.0.20.1", "10.0.10.254", "10.0.20.254");
    cfg(s, "interface Ethernet 0", "ip address 10.0.10.254/24", "exit", "interface Ethernet 1", "ip address 10.0.20.254/24");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    expect(Object.keys(db(s, "CONFIG_DB", "INTERFACE"))).toEqual(expect.arrayContaining(["Ethernet0|10.0.10.254/24", "Ethernet1|10.0.20.254/24"]));
    expect(Object.keys(db(s, "APPL_DB", "ROUTE_TABLE"))).toEqual(expect.arrayContaining(["10.0.10.0/24", "10.0.20.0/24"]));
  });

  it("5 and 9. VLAN trunk: untagged at the PC, tagged between the switches", () => {
    const [a, b, s1, s2] = [pc("10.0.10.1"), pc("10.0.10.2"), sw(), sw()];
    cable(a, 0, s1, 0);
    cable(s1, 1, s2, 1);
    cable(s2, 0, b, 0);
    for (const s of [s1, s2]) expect(cfg(s, "interface Vlan 10", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "switchport trunk allowed Vlan 10")).toEqual([]);
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(OK);
    expect(sent(a, echo)[0].frame!.vlan).toBeUndefined();
    const onTrunk = sent(s1, echo)[0].frame!;
    const atB = sent(s2, echo)[0].frame!;
    expect(onTrunk.vlan?.vlanId).toBe(10);
    expect(atB.vlan).toBeUndefined();
    expect(onTrunk.meta.sizeBytes - atB.meta.sizeBytes).toBe(4); // the 802.1Q tag
    expect(db(s1, "CONFIG_DB", "VLAN_MEMBER")["Vlan10|Ethernet1"]).toMatchObject({ tagging_mode: "tagged" });
  });

  it("6. cabling alone creates no ARP entry; the first ping does", () => {
    const { a, b, s } = lan();
    expect([dev(a), dev(b), dev(s)].map((d) => d.arpTable.length)).toEqual([0, 0, 0]);
    run(a, "ping -c 1 10.0.10.2");
    const types = S().events.map((e) => e.type);
    expect(types.indexOf("ARP_REQUEST")).toBeLessThan(types.indexOf("ARP_REPLY"));
    expect(types.indexOf("ARP_REPLY")).toBeLessThan(S().events.findIndex((e) => e.type === "FRAME_SENT" && echo(e)));
    expect(dev(a).arpTable).toEqual([expect.objectContaining({ ip: "10.0.10.2", mac: dev(b).interfaces[0].mac })]);
    run(a, "ping -c 1 10.0.10.2");
    expect(S().events.some((e) => e.type === "ARP_REQUEST")).toBe(false); // cached now
  });

  it("7. static ARP: creation skips resolution, deletion restores it", () => {
    const { a, b } = lan();
    const mac = dev(b).interfaces[0].mac;
    expect(run(a, `ip neigh add 10.0.10.2 lladdr ${mac} dev eth0`)).not.toMatch(/error/i);
    run(a, "ping -c 1 10.0.10.2");
    expect(S().events.some((e) => e.type === "ARP_REQUEST" && e.deviceId === a)).toBe(false);
    run(a, "ip neigh del 10.0.10.2 dev eth0");
    expect(dev(a).arpTable.some((e) => e.ip === "10.0.10.2")).toBe(false);
    run(a, "ping -c 1 10.0.10.2");
    expect(S().events.some((e) => e.type === "ARP_REQUEST" && e.deviceId === a)).toBe(true);
  });

  it("8. unknown unicast is flooded, then learned", () => {
    const { a, b, s } = lan();
    const c = pc("10.0.10.3");
    cable(c, 0, s, 2);
    run(a, "ping -c 1 10.0.10.2");
    run(s, "end");
    S().runCliScript(s, ["clear mac address-table dynamic all"]);
    expect(dev(s).macTable).toEqual([]);
    run(a, "ping -c 1 10.0.10.2");
    expect(sent(s, echo).map((e) => e.interfaceName).sort()).toEqual(["Ethernet1", "Ethernet2"]);
    run(a, "ping -c 1 10.0.10.2");
    expect(sent(s, echo).map((e) => e.interfaceName)).toEqual(["Ethernet1"]);
    expect(dev(b).interfaces[0].statistics.rxFrames).toBeGreaterThan(0);
  });

  it("10. static route creation and deletion", () => {
    const [a, b, s1, s2] = [pc("10.0.1.1", "10.0.1.254"), pc("10.0.2.1", "10.0.2.254"), sw(), sw()];
    cable(a, 0, s1, 0);
    cable(s1, 1, s2, 1);
    cable(s2, 0, b, 0);
    cfg(s1, "interface Ethernet 0", "ip address 10.0.1.254/24", "exit", "interface Ethernet 1", "ip address 10.0.12.1/30", "exit", "ip route 10.0.2.0/24 10.0.12.2");
    cfg(s2, "interface Ethernet 0", "ip address 10.0.2.254/24", "exit", "interface Ethernet 1", "ip address 10.0.12.2/30", "exit", "ip route 10.0.1.0/24 10.0.12.1");
    expect(run(a, "ping -c 1 10.0.2.1")).toMatch(OK);
    expect(db(s1, "APPL_DB", "ROUTE_TABLE")["10.0.2.0/24"]).toMatchObject({ nexthop: "10.0.12.2", ifname: "Ethernet1" });
    expect(asic(s1, "ROUTE_ENTRY").some(([k]) => k.includes("10.0.2.0/24"))).toBe(true);
    cfg(s1, "no ip route 10.0.2.0/24 10.0.12.2");
    expect(db(s1, "APPL_DB", "ROUTE_TABLE")["10.0.2.0/24"]).toBeUndefined();
    expect(run(a, "ping -c 1 10.0.2.1")).toMatch(/Net Unreachable/);
  });

  it("11. interface shutdown and recovery", () => {
    const { a, b, s } = lan();
    cfg(s, "interface Ethernet 1", "shutdown");
    expect(port(s, "Ethernet1")).toMatchObject({ adminState: "down", operState: "down" });
    expect(dev(b).interfaces[0].operState).toBe("down"); // carrier is lost at the far end too
    expect(db(s, "CONFIG_DB", "PORT").Ethernet1).toMatchObject({ admin_status: "down" });
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(/100% packet loss/);
    cfg(s, "interface Ethernet 1", "no shutdown");
    expect(run(a, "ping -c 1 10.0.10.2")).toMatch(OK);
  });

  it("12. ACL drops are explained and counted", () => {
    const { a, s } = lan("10.0.10.1", "10.0.20.1", "10.0.10.254", "10.0.20.254");
    const errors = cfg(s, "interface Ethernet 0", "ip address 10.0.10.254/24", "exit", "interface Ethernet 1", "ip address 10.0.20.254/24", "exit", "ip access-list BLOCK", "seq 10 deny icmp any any", "seq 20 permit ip any any", "exit", "interface Ethernet 0", "ip access-group BLOCK in");
    expect(errors).toEqual([]);
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/100% packet loss/);
    expect(S().events.some((e) => e.type === "FRAME_DROPPED" && /ACL BLOCK seq 10 deny/.test(e.message))).toBe(true);
    expect(port(s, "Ethernet0").statistics.rxDropped).toBe(1);
    expect(show(s, "show ip access-lists BLOCK")).toMatch(/seq 10 deny icmp.*1 packets/);
    expect(Object.keys(db(s, "CONFIG_DB", "ACL_RULE")).length).toBe(2);
  });

  it("13. deleting devices and cables updates the far end", () => {
    const { a, b, s } = lan("10.0.10.1", "10.0.20.1", "10.0.10.254", "10.0.20.254");
    cfg(s, "interface Ethernet 0", "ip address 10.0.10.254/24", "exit", "interface Ethernet 1", "ip address 10.0.20.254/24");
    run(a, "ping -c 1 10.0.20.1");
    S().disconnect(S().network.connections.find((c) => [c.a.deviceId, c.b.deviceId].includes(a))!.id);
    expect(port(s, "Ethernet0").operState).toBe("down");
    expect(dev(s).routingTable.some((r) => r.destination === "10.0.10.0")).toBe(false);
    S().removeDevice(b);
    expect(S().network.connections).toEqual([]);
    expect(port(s, "Ethernet1")).toMatchObject({ operState: "down", connectedTo: undefined });
    expect(dev(s).routingTable.some((r) => r.destination === "10.0.20.0"), "the connected route of a dead port is withdrawn").toBe(false);
  });

  it("14 and 16. save, work in another lab, restore: nothing leaks between sessions", async () => {
    const { a, s } = lan();
    cfg(s, "interface Vlan 77");
    run(a, "ping -c 1 10.0.10.2");
    S().appendTerminal(a, [{ kind: "output", text: "marker-of-lab-1" }]);
    const changes = S().configChanges;
    const first = (await S().saveToCloud("Lab 1")).id!;
    S().startMission("acl-trouble-order");
    S().openDeviceView(Object.keys(S().network.devices)[0]);
    const second = (await S().saveToCloud("Lab 2")).id!;
    expect(second).not.toBe(first);

    await S().loadFromCloud(first);
    expect(S().labName).toBe("Lab 1");
    expect(dev(s).config.vlans!.map((v) => v.id)).toContain(77);
    expect(S().terminals[a].some((l) => l.text === "marker-of-lab-1")).toBe(true);
    expect({ mission: S().mission, view: S().deviceViewId, changes: S().configChanges, control: S().controlEvents, captures: S().captures }).toEqual({ mission: null, view: null, changes, control: [], captures: [] });
    await S().loadFromCloud(second);
    expect(JSON.stringify(S().configChanges)).not.toContain("Vlan77");
    expect(JSON.stringify(S().network)).not.toContain('"id":77');
    expect(JSON.stringify(S().terminals)).not.toContain("marker-of-lab-1");
  });

  it("16b. importing a lab never overwrites the saved session that was open", async () => {
    lan();
    const file = S().exportLab();
    S().newLab();
    const s = sw();
    run(s, "end");
    const saved = (await S().saveToCloud("Keep me")).id!;
    S().execCommand(s, "configure terminal");
    expect(S().importLab(file)).toBe(true);
    expect(S().currentSessionId).not.toBe(saved);
    expect(S().cliMode).toEqual({}); // prompts of the old lab's devices are gone
    await S().saveToCloud();
    await S().loadFromCloud(saved);
    expect(S().labName).toBe("Keep me");
    expect(Object.keys(S().network.devices)).toHaveLength(1);
  });

  it("18. a terminal change is in every view's source: ports, databases, config changes", () => {
    const { s } = lan();
    cfg(s, "interface Ethernet 3", "description uplink", "mtu 9000", "shutdown");
    expect(port(s, "Ethernet3").adminState).toBe("down");
    expect(db(s, "CONFIG_DB", "PORT").Ethernet3).toMatchObject({ admin_status: "down" });
    expect(S().configChanges.some((c) => c.deviceId === s)).toBe(true);
  });

  it("20. invalid configuration and unsupported commands give an error, not invented success", () => {
    const { a, s } = lan();
    expect(run(a, "ip addr add 300.1.1.1/24 dev eth0")).toMatch(/invalid|error/i);
    expect(dev(a).interfaces[0].ipv4).toEqual([{ address: "10.0.10.1", prefix: 24 }]);
    expect(run(a, "frobnicate")).toMatch(/command not found/);
    expect(cfg(s, "interface Vlan 9999").join()).toMatch(/invalid/i);
    expect(cfg(s, "interface Ethernet 0", "ip address 10.0.0.1/99").join()).toMatch(/usage/i);
    const hasVlan = () => (dev(s).config.vlans ?? []).some((v) => v.id === 30);
    cfg(s, "interface Vlan 30");
    expect(hasVlan()).toBe(true);
    cfg(s, "no interface Vlan 30");
    expect(hasVlan()).toBe(false);
    expect(run(s, "show frobnicate")).toMatch(/Invalid input detected at "\^" marker/);
    expect(S().importLab("{}")).toBe(false);
    expect(S().importLab('{"devices":[{"id":1}]}')).toBe(false);
    expect(Object.keys(S().network.devices)).toHaveLength(3); // the lab is untouched
  });
});

describe("forwarding in the chip", () => {
  it("two subnets without a gateway: the PC has no route and sends nothing", () => {
    const { a } = lan("10.0.10.1", "10.0.20.1");
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(/Network is unreachable/);
    expect(sent(a)).toEqual([]);
    expect(dev(a).arpTable).toEqual([]);
  });

  it("a broadcast reaches every port of its VLAN, no port of another, and is never learned as an address", () => {
    const { a, b, s } = lan();
    const [c, d] = [pc("10.0.10.3"), pc("10.0.10.4")];
    cable(c, 0, s, 2);
    cable(d, 0, s, 3);
    cfg(s, "interface Vlan 10", "exit", "interface Vlan 20", "exit", ...[0, 1, 2].flatMap((n) => [`interface Ethernet ${n}`, "switchport access Vlan 10", "exit"]), "interface Ethernet 3", "switchport access Vlan 20");
    run(a, "ping -c 1 10.0.10.2");
    const arp = (e: SimEvent) => e.frame?.arp?.op === "request" && e.frame.arp.senderIp === "10.0.10.1";
    expect(sent(s, arp).map((e) => e.link!.toDeviceId).sort()).toEqual([b, c].sort());
    expect(dev(s).macTable.map((m) => m.mac.toLowerCase())).not.toContain("ff:ff:ff:ff:ff:ff");
  });

  it("switched and routed pings cross the chip only; a ping to the switch itself goes to its CPU", () => {
    const { a, b, s } = lan("10.0.10.1", "10.0.20.1", "10.0.10.254", "10.0.20.254");
    cfg(s, "interface Ethernet 0", "ip address 10.0.10.254/24", "exit", "interface Ethernet 1", "ip address 10.0.20.254/24");
    run(a, "ping -c 1 10.0.20.1"); // resolves ARP, which is the CPU's work
    const cpu = () => packetHops(S().events).filter((h) => h.frame?.icmp).filter((h) => (h.toDeviceId === s && hopUsesCpu(dev(s), h, "in")) || (h.fromDeviceId === s && hopUsesCpu(dev(s), h, "out")));
    expect(run(a, "ping -c 1 10.0.20.1")).toMatch(OK);
    expect(sent(b, () => true).length).toBeGreaterThan(0);
    expect(cpu()).toEqual([]);
    expect(run(a, "ping -c 1 10.0.10.254")).toMatch(OK);
    expect(cpu()).toHaveLength(2); // the request in, the reply out
  });
});

it("choosing a packet anywhere moves the animation to it, and leaves it there", () => {
  const { a } = lan();
  run(a, "ping -c 1 10.0.10.2");
  const hops = packetHops(S().events);
  const i = hops.findIndex((h) => h.frame?.icmp);
  expect(i).toBeGreaterThan(0);
  S().startPacketAnim();
  S().selectEvent(hops[i].id);
  expect(S().packetAnim).toMatchObject({ index: i, paused: true });
  S().selectEvent(S().events.find((e) => e.type === "MAC_LEARNED")!.id); // a decision, not a packet on a cable
  expect(S().packetAnim.index).toBe(i);
});

describe("17. packet capture during generated traffic", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    S().stopTraffic();
    vi.useRealTimers();
  });

  it("tcpdump on one device shows traffic started elsewhere, and counters match", () => {
    const { a, b, s } = lan();
    S().execCommand(b, "tcpdump -i eth0 udp");
    const spec = { srcDeviceId: a, dstIp: "10.0.10.2", protocol: "udp" as const, srcPort: 40000, dstPort: 5001, size: 100, count: 10, intervalMs: 100, continuous: false };
    expect(S().startTraffic(spec as never)).toBeNull();
    vi.advanceTimersByTime(3000);
    expect(S().traffic).toMatchObject({ sent: 10, failed: 0, running: false });
    S().stopLiveCapture(b);
    const text = S().terminals[b].map((l) => l.text);
    expect(text.filter((l) => /10\.0\.10\.1\.40000 > 10\.0\.10\.2\.5001/.test(l))).toHaveLength(10);
    expect(text.join("\n")).toMatch(/10 packets captured/);
    expect(port(s, "Ethernet1").statistics.txFrames).toBeGreaterThanOrEqual(10);
  });
});

describe("suspected store defects", () => {
  it("names stay unique after a delete", () => {
    const ids = [1, 2, 3].map(() => S().addDevice("pc"));
    S().removeDevice(ids[0]);
    S().addDevice("pc");
    const names = Object.values(S().network.devices).map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("a name already in use is refused", () => {
    const [a, b] = [S().addDevice("pc"), S().addDevice("pc")];
    S().renameDevice(b, dev(a).name);
    expect(dev(b).name).not.toBe(dev(a).name);
  });

  it("scrollback is bounded", () => {
    const a = S().addDevice("pc");
    for (let i = 0; i < 50; i++) S().appendTerminal(a, Array.from({ length: 200 }, (_, k) => ({ kind: "output" as const, text: `${i}-${k}` })));
    expect(S().terminals[a].length).toBeLessThanOrEqual(5000);
    expect(S().terminals[a].at(-1)!.text).toBe("49-199");
  });

  it("deleting a device ends its capture and its traffic", () => {
    const { a, b } = lan();
    S().execCommand(a, "tcpdump -i eth0");
    S().startTraffic({ srcDeviceId: a, dstIp: "10.0.10.2", protocol: "udp", srcPort: 1, dstPort: 2, size: 10, count: 1, intervalMs: 1000, continuous: true } as never);
    S().removeDevice(a);
    expect(S().liveCaptures[a]).toBeUndefined();
    expect(S().traffic?.running ?? false).toBe(false);
    S().removeDevice(b);
  });
});

describe("packet sizes", () => {
  it.each(["56", "100"])("an echo reply is as long as its request (ping -s %s)", (size) => {
    const { a } = lan();
    run(a, `ping -c 1 -s ${size} 10.0.10.2`);
    const sizes = S().events.filter((e) => e.type === "FRAME_SENT" && e.frame?.icmp).map((e) => e.frame!.meta.sizeBytes);
    expect(sizes).toHaveLength(4);
    expect(new Set(sizes)).toEqual(new Set([Number(size) + 8 + 20 + 14 + 4]));
  });
});

describe("ip link flags", () => {
  it("a port without a cable shows NO-CARRIER, one with a link LOWER_UP, one shut down neither", () => {
    useLabStore.getState().newLab();
    useLabStore.getState().loadSample();
    const pc = Object.values(useLabStore.getState().network.devices).find((d) => d.name === "PC1")!;
    const link = () => useLabStore.getState().execCommand(pc.id, "ip link show eth0").output[0].text;
    expect(link()).toContain("<BROADCAST,MULTICAST,UP,LOWER_UP>");
    useLabStore.getState().disconnect(useLabStore.getState().network.connections[0].id);
    expect(link()).toContain("<NO-CARRIER,BROADCAST,MULTICAST,UP>");
    useLabStore.getState().setAdminState(pc.id, `${pc.id}-if0`, false);
    expect(link()).toContain("<BROADCAST,MULTICAST>");
  });
});
