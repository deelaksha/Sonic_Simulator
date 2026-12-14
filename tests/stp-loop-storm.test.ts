/** STP on a ring of three switches: one port blocks; without STP the ring is a real layer-2 loop. */
import "../lib/commands/sonic-cli/features";
import { readFileSync } from "fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { setGrammar } from "../lib/sonic/grammar";
import { getStpPortState, stpCounters } from "../lib/protocols/stp-daemon";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));

const SW = ["SW1", "SW2", "SW3"];
const klish = (d: string, ...lines: string[]) => S().runCliScript(byName(d).id, ["configure terminal", ...lines, "end"]);
const run = (d: string, c: string) => out(S().execCommand(byName(d).id, c));
const state = (d: string, port: string, vid?: number) => getStpPortState(byName(d), byName(d).interfaces.find((i) => i.name === port)!.id, S().network, vid);
const blocked = (vid?: number) => SW.flatMap((s) => ["Ethernet0", "Ethernet1"].filter((p) => state(s, p, vid) === "BLOCKING").map((p) => `${s}:${p}`));
const loops = () => S().events.filter((e) => /layer-2 loop/.test(e.message)).length;
const moves = () => S().events.filter((e) => /moved to/.test(e.message)).length;
/** A broadcast that nobody answers: the ARP request for an unused address. */
const broadcast = () => run("H1", "arping -c 1 10.1.0.99");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 19, 9, 0, 0));
  resetAll();
  S().newLab();
  const sw = SW.map((n) => {
    const d = S().addDevice("switch", undefined, 4);
    S().renameDevice(d, n);
    return d;
  });
  ["H1", "H2", "H3"].forEach((n, i) => {
    const h = S().addDevice("pc");
    S().renameDevice(h, n);
    S().setInterfaceIp(h, `${h}-if0`, `10.1.0.1${i + 1}`, 24);
    S().connect(h, `${h}-if0`, sw[i], `${sw[i]}-if2`);
    S().connect(sw[i], `${sw[i]}-if1`, sw[(i + 1) % 3], `${sw[(i + 1) % 3]}-if0`);
  });
  klish("SW1", "spanning-tree priority 4096");
  advance(5000, 500);
});
afterEach(() => vi.useRealTimers());

describe("spanning tree on a ring", () => {
  it("blocks exactly one port, BPDUs reach it, and a broadcast crosses each switch once", () => {
    expect(blocked()).toHaveLength(1);
    const [sw, port] = blocked()[0].split(":");
    expect(stpCounters(byName(sw))[port].rx).toBeGreaterThan(0);
    broadcast();
    expect(loops()).toBe(0);
    expect(moves()).toBe(0);
    expect(run("H1", "ping -c 2 10.1.0.13")).toMatch(/2 received/);
  });

  it("no spanning-tree mode on every switch: the broadcast circulates, MACs flap, hosts are cut off, and the run stays bounded", () => {
    for (const s of SW) expect(klish(s, "no spanning-tree mode")).toEqual([]);
    advance(3000, 500);
    expect(blocked()).toEqual([]);
    expect(run("SW1", "show spanning-tree")).toMatch(/disabled/);
    const before = byName("SW1").interfaces[0].statistics.txFrames;
    broadcast();
    expect(byName("SW1").interfaces[0].statistics.txFrames - before).toBeGreaterThan(5);
    expect(loops()).toBeGreaterThan(0);
    expect(moves()).toBeGreaterThan(0);
    expect(S().events.length).toBeLessThan(2500);
    expect(run("H1", "ping -c 1 10.1.0.13")).toMatch(/0 received/);
    // H1 is on Ethernet2, but its own broadcast came back over the ring
    expect(byName("SW1").macTable.find((e) => e.mac.toLowerCase() === byName("H1").interfaces[0].mac.toLowerCase())!.interfaceId).not.toMatch(/if2$/);

    const tx = stpCounters(byName("SW1")).Ethernet0.tx;
    advance(5000, 500);
    expect(stpCounters(byName("SW1")).Ethernet0.tx).toBe(tx); // no more BPDUs
    for (const s of SW) klish(s, "spanning-tree mode rapid-pvst");
    advance(5000, 500);
    expect(blocked()).toHaveLength(1);
    expect(run("H1", "ping -c 2 10.1.0.13")).toMatch(/2 received/);
  });

  it("one switch without STP opens the loop: its neighbours get no BPDUs through it", () => {
    klish("SW3", "no spanning-tree mode");
    expect(blocked()).toEqual([]);
    broadcast();
    expect(loops()).toBeGreaterThan(0);
  });

  it("no spanning-tree enable and bpdufilter on the blocked port open the loop too", () => {
    for (const cmd of ["no spanning-tree enable", "spanning-tree bpdufilter enable"]) {
      const [sw, port] = blocked()[0].split(":");
      klish(sw, `interface ${port.replace("net", "net ")}`, cmd);
      expect(blocked(), cmd).toEqual([]);
      broadcast();
      expect(loops(), cmd).toBeGreaterThan(0);
      klish(sw, `interface ${port.replace("net", "net ")}`, "spanning-tree enable", "no spanning-tree bpdufilter");
      expect(blocked(), cmd).toHaveLength(1);
    }
  });

  it("no spanning-tree vlan: only that VLAN loops", () => {
    for (const s of SW) {
      klish(s, "vlan 10", ...[0, 1].flatMap((n) => [`interface Ethernet ${n}`, "switchport trunk allowed Vlan 10,20", "exit"]), "vlan 20", "interface Ethernet 2", "switchport access Vlan 10", "exit", "no spanning-tree vlan 10");
    }
    expect(blocked(10)).toEqual([]);
    expect(blocked(20)).toHaveLength(1);
    broadcast();
    expect(loops()).toBeGreaterThan(0);
    for (const s of SW) klish(s, "interface Ethernet 2", "switchport access Vlan 20");
    broadcast();
    expect(loops()).toBe(0);
  });

  it("a disabled spanning tree stays disabled over write memory and config reload", () => {
    klish("SW3", "no spanning-tree mode");
    run("SW3", "write memory");
    run("SW3", "exit");
    run("SW3", "config reload -y");
    expect(run("SW3", "show spanning-tree")).toMatch(/disabled/);
  });

  it("a port with an IP address is not in the bridge: a broadcast does not leak out of it", () => {
    klish("SW1", "no spanning-tree mode", "interface Ethernet 1", "ip address 10.9.0.1/30");
    const before = byName("SW1").interfaces.find((i) => i.name === "Ethernet1")!.statistics.txFrames;
    run("H1", "arping -c 1 10.1.0.99");
    expect(byName("SW1").interfaces.find((i) => i.name === "Ethernet1")!.statistics.txFrames).toBe(before);
    expect(loops()).toBe(0);
  });
});
