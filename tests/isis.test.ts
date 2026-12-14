/**
 * IS-IS daemon end to end on the store with fake time: bytes on the wire,
 * adjacencies, DIS, LSP database, SPF, routes, failures and cleanup.
 */
import "../lib/commands/sonic-cli/features";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { registerLab } from "../lib/labs";
import { vtysh } from "../lib/labs/isis-lab";
import { frameToBytes } from "../lib/sflow/wire";
import { describeFrame, encapsulationStack } from "../lib/models/packet";
import { isisRuntime, lspLife } from "../lib/protocols/isis-daemon";
import { parseLsp } from "../lib/protocols/isis-wire";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

const bash = (name: string, cmd: string) => {
  const id = byName(name).id;
  if ((S().cliMode[id] ?? (byName(name).type === "switch" ? ["exec"] : [])).length) S().execCommand(id, "exit");
  return out(S().execCommand(id, cmd));
};
const show = (name: string, cmd: string) => bash(name, vtysh([cmd]));
/** Configure a node: `conf(S1, "router isis 1", "is-type level-1")`; any error fails the test. */
const conf = (name: string, ...lines: string[]) => expect(bash(name, vtysh(["configure terminal", ...lines]))).toBe("");
const rt = (name: string) => isisRuntime(byName(name))!;
const circuit = (name: string, iface: string) => rt(name).circuits.find((c) => c.name === iface)!;
/** "S2/1 Up" for every adjacency on an interface. */
const adjs = (name: string, iface: string) =>
  show(name, "show isis neighbor").split("\n").slice(2).map((l) => l.trim().split(/\s+/)).filter((w) => w[1] === iface).map((w) => `${w[0]}/${w[2]} ${w[3]}`);
const routes = (name: string, dest: string) => byName(name).routingTable.filter((r) => r.type === "isis" && `${r.destination}/${r.prefix}` === dest).map((r) => `${r.nextHop} ${r.metric}`).sort();
const ping = (from: string, ip: string) => /1 received|1 packets received/.test(bash(from, `ping -c 1 ${ip}`));
const klish = (name: string, ...lines: string[]) => S().runCliScript(byName(name).id, lines);

/** Frames to the IS-IS multicast addresses, as raw bytes. */
const sent = (name: string) => {
  const id = byName(name).id;
  return S().captures.filter((c) => c.deviceId === id && c.dir === "tx" && /^(01:80:C2:00:00:1[45]|09:00:2B:00:00:05)$/i.test(c.frame.ethernet.dstMac)).map((c) => ({ c, b: frameToBytes(c.frame) }));
};

// --- a decoder written from ISO 10589 / RFC 1195, independent of isis-wire.ts ----------

const hexOf = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
function tlvsOf(pdu: Uint8Array, from: number): Map<number, Uint8Array[]> {
  const m = new Map<number, Uint8Array[]>();
  let o = from;
  while (o < pdu.length) {
    m.set(pdu[o], [...(m.get(pdu[o]) ?? []), pdu.slice(o + 2, o + 2 + pdu[o + 1])]);
    o += 2 + pdu[o + 1];
  }
  expect(o).toBe(pdu.length);
  return m;
}
/** ISO 8473 checksum verification with running sums, no shortcuts. */
function checksumHolds(bytes: Uint8Array): boolean {
  let c0 = 0;
  let c1 = 0;
  for (const x of bytes) {
    c0 += x;
    c1 += c0;
  }
  return c0 % 255 === 0 && c1 % 255 === 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetAll();
});
afterEach(() => vi.useRealTimers());

describe("IS-IS PDUs on the wire", () => {
  beforeEach(() => S().loadFeatureLab("isis"));

  it("LAN hello: 802.2 LLC to 01:80:C2:00:00:14/15, fixed header, TLVs, padded to the MTU while the adjacency forms", () => {
    advance(200);
    const { b } = sent("S1").find((x) => x.b[5] === 0x14)!;
    expect(hexOf(b.slice(0, 6))).toBe("0180c2000014");
    expect(hexOf(b.slice(12, 14))).toBe("8870"); // longer than 1535 bytes: jumbo LLC EtherType
    expect(b.length).toBe(14 + 9100);
    expect(hexOf(b.slice(14, 17))).toBe("fefe03");
    const pdu = b.slice(17);
    // 0x83, header length 27, version 1, id length 0 (= 6), type 15, version 1, reserved, max areas 0 (= 3)
    expect(Array.from(pdu.slice(0, 8))).toEqual([0x83, 27, 1, 0, 15, 1, 0, 0]);
    expect(pdu[8]).toBe(3); // circuit type L1L2
    expect(hexOf(pdu.slice(9, 15))).toBe("000000000001");
    expect((pdu[15] << 8) | pdu[16]).toBe(30); // holding time 3 s x 10
    expect((pdu[17] << 8) | pdu[18]).toBe(pdu.length);
    expect(pdu[19]).toBe(64);
    const t = tlvsOf(pdu, 27);
    expect(hexOf(t.get(1)![0])).toBe("03490001");
    expect(hexOf(t.get(129)![0])).toBe("cc");
    expect(Array.from(t.get(132)![0])).toEqual([10, 0, 12, 1]);
    expect(t.get(6)).toBeUndefined(); // nobody heard yet
    expect(t.get(8)!.length).toBeGreaterThan(30);
  });

  it("once the adjacency is up the hello is a short 802.3 frame that lists the neighbour's MAC", () => {
    advance(9000);
    const { b, c } = sent("S1").filter((x) => x.b[5] === 0x15 && x.b[21] === 16).pop()!;
    expect((b[12] << 8) | b[13]).toBe(b.length - 14); // a length, not an EtherType
    const t = tlvsOf(b.slice(17, 14 + ((b[12] << 8) | b[13])), 27);
    expect(hexOf(t.get(6)![0])).toBe(circuit("S2", "Ethernet0").mac.replace(/:/g, "").toLowerCase());
    expect(t.get(8)).toBeUndefined();
    const layers = describeFrame(c.frame);
    expect(layers[0].fields[2].value).toMatch(/^Length \d+ \(IEEE 802\.3\)$/);
    expect(layers.find((l) => l.title.startsWith("IS-IS"))!.fields.find((f) => f.label === "PDU")!.value).toMatch(/^L2 Lan IIH, src-id 0000\.0000\.0001/);
    expect(encapsulationStack(c.frame)).toEqual(["Ethernet Frame", "IS-IS PDU"]);
  });

  it("point-to-point hello goes to 09:00:2B:00:00:05 with the three-way TLV (RFC 5303)", () => {
    advance(5000);
    const { b } = sent("S1").filter((x) => x.b[0] === 0x09 && x.b[21] === 17).pop()!;
    const v = tlvsOf(b.slice(17), 20).get(240)![0];
    expect(v[0]).toBe(0); // Up
    expect(hexOf(v.slice(5, 11))).toBe("000000000004");
  });

  it("every LSP on the wire has a correct checksum, and it protects the contents", () => {
    advance(12_000);
    const lsps = sent("S1").filter((x) => x.b[21] === 18 || x.b[21] === 20);
    expect(lsps.length).toBeGreaterThan(5);
    for (const { b } of lsps) {
      const pdu = b.slice(17, 17 + ((b[25] << 8) | b[26]));
      expect(checksumHolds(pdu.slice(12))).toBe(true);
      const bad = pdu.slice();
      bad[40] ^= 1;
      expect(checksumHolds(bad.slice(12))).toBe(false);
    }
    const own = lsps.filter((x) => hexOf(x.b.slice(29, 37)) === "0000000000010000").pop()!.b;
    const t = tlvsOf(own.slice(17, 17 + ((own[25] << 8) | own[26])), 27);
    expect(String.fromCharCode(...t.get(137)![0])).toBe("S1");
    // TLV 135: metric 10, /30, three prefix octets and a part
    expect(hexOf(t.get(135)![0])).toContain("0000000a1e0a000c00");
  });

  it("tcpdump prints 802.3 / LLC and the PDU", () => {
    advance(9000);
    bash("S1", "sudo tcpdump -i Ethernet0 -e -c 4");
    advance(4000);
    const text = S().terminals[byName("S1").id].map((l) => l.text).join("\n");
    expect(text).toMatch(/> 01:80:c2:00:00:1[45], 802\.3, length \d+: LLC, dsap OSI \(0xfe\) Individual, ssap OSI \(0xfe\) Command, ctrl 0x03: IS-IS, L[12] /);
  });
});

describe("IS-IS lab", () => {
  beforeEach(() => {
    S().loadFeatureLab("isis");
    advance(15_000);
  });

  it("levels follow the areas, with ECMP routes and hosts that reach each other", () => {
    expect(adjs("S1", "Ethernet0")).toEqual(["S2/1 Up", "S2/2 Up"]);
    expect(adjs("S1", "Ethernet1")).toEqual(["S4/2 Up"]); // other area: level 2 only
    expect(adjs("S3", "Ethernet0")).toEqual(["S4/3 Up"]); // same area on a p2p circuit: one L1L2 adjacency
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.12.2 30", "10.0.14.2 30"]);
    expect(show("S1", "show ip route isis")).toMatch(/I>\* 192\.168\.3\.0\/24 \[115\/30\] via 10\.0\.12\.2, Ethernet0, weight 1/);
    expect(ping("H1", "192.168.3.10")).toBe(true);
  });

  it("routes reach the kernel, APPL_DB and ASIC_DB; a connected prefix keeps the connected route", () => {
    expect(bash("S1", "ip route")).toContain("192.168.3.0/24 via 10.0.12.2 dev Ethernet0");
    expect(bash("S1", "ip route")).not.toContain("10.0.12.0/30 via");
    expect(show("S1", "show ip route isis")).toMatch(/^I {3}10\.0\.12\.0\/30 \[115\/20\]/m); // in the RIB, not selected
    expect(bash("S1", "sonic-db-cli APPL_DB HGETALL ROUTE_TABLE:192.168.3.0/24")).toContain("'protocol': 'isis'");
    expect(bash("S1", "sonic-db-cli APPL_DB HGETALL ROUTE_TABLE:10.0.12.0/30")).toContain("'protocol': 'connected'");
    expect(bash("S1", "sonic-db-cli ASIC_DB KEYS '*ROUTE_ENTRY*'")).toContain("192.168.3.0/24");
  });

  it("the highest MAC is DIS at equal priority and originates the pseudonode; priority moves it", () => {
    expect(show("S2", "show isis interface detail")).toMatch(/LAN Priority: 64, is DIS/);
    expect(show("S1", "show isis database")).toMatch(/^S2\.01-00 /m);
    conf("S1", "interface Ethernet0", "isis priority 100 level-2");
    advance(15_000);
    expect(circuit("S1", "Ethernet0").dr.map((x) => x.isDis)).toEqual([false, true]);
    expect(show("S2", "show isis database")).toMatch(/Level-2[\s\S]*^S1\.01-00 +\d+ +0x0000000\d +0x(?!0000)/m);
    // The old level-2 pseudonode is purged everywhere: header only, lifetime and checksum 0.
    expect(show("S3", "show isis database")).toMatch(/^S2\.01-00 +27 +0x[0-9a-f]{8} +0x0000 +\(\d+\)/m);
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.12.2 30", "10.0.14.2 30"]);
  });

  it("SPF follows isis metric", () => {
    conf("S1", "interface Ethernet0", "isis metric level-2 50");
    advance(5000);
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.14.2 30"]);
    expect(routes("S1", "10.255.0.2/32")).toEqual(["10.0.12.2 20"]); // same area: the level-1 route is preferred
    conf("S1", "interface Ethernet0", "no isis metric level-2");
    advance(5000);
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.12.2 30", "10.0.14.2 30"]);
  });

  it("reconverges around a shut interface and back", () => {
    klish("S2", "configure terminal", "interface Ethernet 1", "shutdown", "end");
    advance(5000);
    expect(adjs("S3", "Ethernet1")).toEqual([]);
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.14.2 30"]);
    expect(routes("S2", "192.168.3.0/24")).toEqual(["10.0.12.1 40"]);
    expect(ping("H1", "192.168.3.10")).toBe(true);
    klish("S2", "configure terminal", "interface Ethernet 1", "no shutdown", "end");
    advance(15_000);
    expect(routes("S2", "192.168.3.0/24")).toEqual(["10.0.23.2 20"]);
    expect(bash("S3", "show logging")).toMatch(/%ADJCHANGE: Adjacency to S2 \(Ethernet1\) for level-2 changed from Up to Down/);
  });

  it("a neighbour that dies silently is dropped when the holding time expires", () => {
    bash("S4", "sudo config feature state bgp disabled"); // kills the FRR container
    advance(20_000);
    expect(adjs("S1", "Ethernet1")).toEqual(["S4/2 Up"]);
    advance(12_000);
    expect(adjs("S1", "Ethernet1")).toEqual([]);
    expect(routes("S1", "10.255.0.4/32")).toEqual([]);
    expect(bash("S1", "show logging")).toContain("changed from Up to Down, holding time expired");
    expect(show("S4", "show isis neighbor")).toMatch(/^Error response from daemon: Container [0-9a-f]+ is not running$/);
  });

  it("deleting the instance removes its adjacencies, database and routes, and the neighbours notice", () => {
    conf("S1", "no router isis 1");
    advance(5000);
    expect(rt("S1")).toBeUndefined();
    expect(byName("S1").routingTable.some((r) => r.type === "isis")).toBe(false);
    expect(bash("S1", "ip route")).not.toContain("192.168.3.0/24");
    expect(show("S1", "show isis neighbor")).toBe("");
    expect(adjs("S2", "Ethernet0")).not.toContain("S1/2 Up");
    expect(routes("S3", "192.168.1.0/24")).toEqual([]);
    expect(ping("H1", "192.168.3.10")).toBe(false);
  });

  it("removing IS-IS from one interface withdraws its prefix and adjacency only", () => {
    conf("S3", "interface Ethernet2", "no ip router isis 1");
    advance(5000);
    expect(routes("S1", "192.168.3.0/24")).toEqual([]);
    expect(routes("S1", "10.255.0.3/32")).toHaveLength(2);
    expect(show("S3", "show running-config")).not.toContain("interface Ethernet2");
  });

  it("a level-1 router gets a default route to the attached router of its area", () => {
    conf("S4", "router isis 1", "is-type level-1");
    advance(15_000);
    expect(adjs("S4", "Ethernet1")).toEqual([]); // S1 is in another area: no common level
    expect(adjs("S4", "Ethernet0")).toEqual(["S3/1 Up"]);
    expect(show("S4", "show isis database")).toMatch(/^S3\.00-00 .* 1\/0\/0$/m);
    expect(routes("S4", "0.0.0.0/0")).toEqual(["10.0.34.1 10"]);
    expect(routes("S4", "192.168.1.0/24")).toEqual([]);
  });

  it("level mismatch: level-1 only against level-2 only gives no adjacency", () => {
    conf("S1", "interface Ethernet0", "isis circuit-type level-1");
    conf("S2", "interface Ethernet0", "isis circuit-type level-2-only");
    advance(35_000);
    expect(adjs("S1", "Ethernet0")).toEqual([]);
    expect(adjs("S2", "Ethernet0")).toEqual([]);
    expect(show("S1", "show isis summary")).toMatch(/Drop counters per PDU type:\n {5}L2 IIH: \d+/);
  });

  it("MTU: padded hellos do not fit the smaller side, which keeps the adjacency from forming", () => {
    klish("S2", "configure terminal", "interface Ethernet 1", "mtu 1500", "shutdown", "end");
    advance(1000);
    klish("S2", "configure terminal", "interface Ethernet 1", "no shutdown", "end");
    advance(15_000);
    expect(adjs("S2", "Ethernet1")).toEqual([]); // S3's 9100-byte hellos are dropped on receive
    expect(adjs("S3", "Ethernet1")).toEqual(["S2/2 Initializing"]);
    conf("S3", "interface Ethernet1", "no isis hello padding");
    advance(10_000);
    expect(adjs("S2", "Ethernet1")).toEqual(["S3/2 Up"]); // without padding the mismatch goes unnoticed
  });

  it("a duplicate system ID is refused and logged", () => {
    conf("S2", "no router isis 1", "router isis 1", "net 49.0001.0000.0000.0001.00");
    advance(35_000);
    expect(adjs("S1", "Ethernet0")).toEqual([]);
    expect(bash("S1", "show logging")).toContain("ISIS-Adj (1): Received IIH with own sysid on Ethernet0 - discard");
  });

  it("authentication: a wrong interface or area password stops hellos or LSPs", () => {
    conf("S1", "interface Ethernet0", "isis password md5 secret");
    advance(35_000);
    expect(adjs("S1", "Ethernet0")).toEqual([]);
    conf("S2", "interface Ethernet0", "isis password md5 secret");
    advance(10_000);
    expect(adjs("S1", "Ethernet0")).toEqual(["S2/1 Up", "S2/2 Up"]);
    for (const s of ["S1", "S2", "S3", "S4"]) conf(s, "router isis 1", `domain-password clear ${s === "S3" ? "wrong" : "right"}`);
    advance(15_000);
    expect(adjs("S3", "Ethernet1")).toEqual(["S2/2 Up"]); // hellos carry the interface password only
    expect(show("S3", "show isis summary")).toMatch(/Drop counters[\s\S]*L2 LSP: \d+/);
    const seq = (s: string) => parseLsp(rt(s).level[1].lspdb["0000000000030000"].pdu).seq;
    expect(seq("S2")).toBeLessThan(seq("S3")); // S2 refuses S3's signed LSP and keeps the old one
    expect(show("S2", "show isis database detail")).toMatch(/^S2\.00-00[^]*?Authentication:\n {4}Password: right/m);
  });

  it("narrow and wide metrics do not understand each other; transition speaks both", () => {
    conf("S4", "router isis 1", "metric-style narrow");
    advance(5000);
    expect(adjs("S4", "Ethernet0")).toEqual(["S3/3 Up"]);
    expect(byName("S4").routingTable.some((r) => r.type === "isis")).toBe(false);
    for (const s of ["S1", "S2", "S3"]) conf(s, "router isis 1", "metric-style transition");
    advance(5000);
    expect(routes("S4", "192.168.1.0/24")).toEqual(["10.0.14.1 20"]);
    expect(show("S4", "show isis database detail")).toMatch(/IP Reachability: 10\.0\.34\.0\/30 \(Metric: 10\)/);
  });

  it("overload: the router stays reachable but carries no transit traffic", () => {
    conf("S4", "router isis 1", "set-overload-bit");
    advance(5000);
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.12.2 30"]);
    expect(routes("S1", "10.255.0.4/32")).toEqual(["10.0.14.2 20"]);
    expect(show("S1", "show isis database")).toMatch(/^S4\.00-00 .* 0\/0\/1$/m);
  });

  it("redistributes static routes into a level, and originates a default route", () => {
    bash("S3", "sudo config route add prefix 172.16.0.0/16 nexthop 192.168.3.10");
    conf("S3", "router isis 1", "redistribute ipv4 static level-2 metric 7", "default-information originate ipv4 level-2 always");
    advance(5000);
    expect(routes("S2", "172.16.0.0/16")).toEqual(["10.0.23.2 17"]);
    expect(routes("S2", "0.0.0.0/0")).toEqual(["10.0.23.2 10"]);
    bash("S3", "sudo config route del prefix 172.16.0.0/16 nexthop 192.168.3.10");
    conf("S3", "router isis 1", "no default-information originate ipv4 level-2");
    advance(5000);
    expect(routes("S2", "172.16.0.0/16")).toEqual([]);
    expect(routes("S2", "0.0.0.0/0")).toEqual([]);
  });

  it("LSP lifetimes count down and are refreshed after 900 s; a dead router's LSP ages out", () => {
    const own = () => rt("S1").level[1].lspdb["0000000000010000"];
    const seq = parseLsp(own().pdu).seq;
    expect(lspLife(own(), Date.now())).toBeLessThan(1200);
    bash("S4", "sudo config feature state bgp disabled");
    advance(1_000_000, 1000);
    expect(parseLsp(own().pdu).seq).toBeGreaterThan(seq);
    expect(show("S1", "show isis database")).toMatch(/^S4\.00-00 /m); // unreachable, but not expired yet
    advance(300_000, 1000);
    expect(show("S1", "show isis database")).not.toContain("S4.00-00");
    expect(adjs("S1", "Ethernet0")).toEqual(["S2/1 Up", "S2/2 Up"]);
  }, 60_000);

  it("configuration survives config save + config reload; runtime state does not", () => {
    bash("S1", "sudo config save -y");
    conf("S1", "no router isis 1");
    advance(2000);
    bash("S1", "sudo config reload -y");
    expect(rt("S1")).toBeUndefined();
    advance(20_000);
    expect(show("S1", "show running-config")).toContain("router isis 1\n net 49.0001.0000.0000.0001.00");
    expect(routes("S1", "192.168.3.0/24")).toEqual(["10.0.12.2 30", "10.0.14.2 30"]);
  });

});

describe("a LAN with three routers behind an ordinary switch", () => {
  registerLab("test-isis-lan", (api) => {
    api.newLab();
    const sw = api.addDevice("switch", { x: 0, y: 0 }, 4);
    api.rename(sw, "SW");
    for (const n of [1, 2, 3]) {
      const r = api.addDevice("router", { x: n * 100, y: 100 }, 2);
      api.rename(r, `R${n}`);
      api.setInterfaceIp(r, `${r}-if0`, `10.1.1.${n}`, 24);
      api.connect(r, `${r}-if0`, sw, `${sw}-if${n - 1}`);
    }
    api.finish("t");
  });
  const port = () => byName("R1").interfaces.find((i) => i.id.endsWith("-if0"))!.name;

  beforeEach(() => {
    S().loadFeatureLab("test-isis-lan");
    for (const n of [1, 2, 3]) conf(`R${n}`, "router isis A", `net 49.0001.0000.0000.000${n}.00`, "is-type level-2-only", "lsp-gen-interval 1", `interface ${port()}`, "ip router isis A");
    advance(15_000);
  });

  it("the switch carries the frames; one DIS, and everybody is a member of its pseudonode", () => {
    expect(adjs("R1", port())).toEqual(["R2/2 Up", "R3/2 Up"]);
    expect(["R1", "R2", "R3"].map((r) => circuit(r, port()).dr[1].isDis)).toEqual([false, false, true]);
    const pseudo = show("R1", "show isis database detail R3.01");
    for (const n of [1, 2, 3]) expect(pseudo).toContain(`Extended Reachability: 0000.0000.000${n}.00 (Metric: 0)`);
  });

  it("when the DIS is unplugged another router takes over", () => {
    conf("R3", "interface " + port(), "no ip router isis A");
    advance(1000);
    expect(adjs("R1", port())).toEqual(["R2/2 Up", "R3/2 Initializing"]); // its last hello lists nobody
    advance(35_000);
    expect(adjs("R1", port())).toEqual(["R2/2 Up"]);
    expect(circuit("R2", port()).dr[1].isDis).toBe(true);
    expect(show("R1", "show isis database")).toMatch(/^R2\.01-00 +\d+ +0x\d+ +0x(?!0000)/m);
  });

  it("a converged router only sends hellos: nothing is flooded, rebuilt or computed again", () => {
    const { tx, level, genDue } = rt("R1");
    advance(30_000);
    expect(rt("R1").tx).toEqual({ ...tx, 16: tx[16] + 10 });
    expect(rt("R1").level[1].spfRuns).toBe(level[1].spfRuns);
    expect(genDue - Date.now()).toBeGreaterThan(600_000);
  });

  it("different VLANs separate the routers", () => {
    bash("SW", "sudo config vlan add 20");
    bash("SW", "sudo config vlan member add -u 20 Ethernet2");
    advance(40_000);
    expect(adjs("R1", port())).toEqual(["R2/2 Up"]);
    expect(adjs("R3", port())).toEqual([]);
  });
});

describe("other interface types", () => {
  registerLab("test-isis-svi", (api) => {
    api.newLab();
    const [a, b] = [1, 2].map((n) => {
      const s = api.addDevice("switch", { x: n * 100, y: 0 }, 4);
      api.rename(s, `A${n}`);
      return s;
    });
    api.connect(a, `${a}-if0`, b, `${b}-if0`);
    api.finish("t");
  });

  it("runs on VLAN interfaces over a trunk, and stops when the VLAN is removed from it", () => {
    S().loadFeatureLab("test-isis-svi");
    for (const n of [1, 2]) {
      klish(`A${n}`, "configure terminal", "interface Vlan 10", `ip address 10.10.0.${n}/24`, "exit", "interface Ethernet 0", "switchport trunk allowed Vlan 10", "exit", "interface Loopback 0", `ip address 10.255.1.${n}/32`, "end");
      conf(`A${n}`, "router isis 1", `net 49.0001.0000.0000.000${n}.00`, "lsp-gen-interval 1", "interface Vlan10", "ip router isis 1", "interface Loopback0", "ip router isis 1");
    }
    advance(15_000);
    expect(adjs("A1", "Vlan10")).toEqual(["A2/1 Up", "A2/2 Up"]);
    expect(routes("A1", "10.255.1.2/32")).toEqual(["10.10.0.2 20"]);
    klish("A2", "configure terminal", "interface Ethernet 0", "no switchport trunk allowed Vlan 10", "end");
    advance(35_000);
    expect(adjs("A1", "Vlan10")).toEqual([]);
    expect(routes("A1", "10.255.1.2/32")).toEqual([]);
  });
});
