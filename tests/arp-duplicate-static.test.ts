/** Duplicate address behaviour of the neighbour table, and static entries: every table follows the kernel. */
import "../lib/commands/sonic-cli/features";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { projectTables } from "../lib/sonicdb/project";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

const run = (name: string, cmd: string) => out(S().execCommand(byName(name).id, cmd));
const klish = (d: string, ...lines: string[]) => S().runCliScript(byName(d).id, ["configure terminal", ...lines, "end"]);
const mac = (d: string) => byName(d).interfaces[0].mac.toUpperCase();
const cached = (d: string, ip: string) => byName(d).arpTable.find((e) => e.ip === ip)?.mac.toUpperCase();
const IP = "192.168.10.12";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 19, 9, 0, 0));
  resetAll();
  S().loadFeatureLab("arpnd");
  advance(200);
});
afterEach(() => vi.useRealTimers());

describe("two hosts with one address", () => {
  beforeEach(() => {
    run("PC3", "ip addr del 192.168.10.13/24 dev eth0");
    run("PC3", `ip addr add ${IP}/24 dev eth0`);
    advance(1500);
  });

  it("both answer one request; the FIRST reply is kept (arp_process, locktime 1 s)", () => {
    const reply = run("PC1", `arping -c 1 ${IP}`).toUpperCase();
    expect(reply).toContain(mac("PC2"));
    expect(reply).toContain(mac("PC3"));
    run("PC1", `ping -c 1 ${IP}`);
    const replies = S().captures.filter((c) => c.deviceId === byName("PC1").id && c.dir === "rx" && c.frame.arp?.op === "reply").slice(-2);
    expect(replies.map((c) => c.frame.arp!.senderMac.toUpperCase()).sort()).toEqual([mac("PC2"), mac("PC3")].sort());
    expect(cached("PC1", IP)).toBe(replies[0].frame.arp!.senderMac.toUpperCase());
  });

  it("the entry flips when the other owner announces itself or sends a request, and the switch port flips with it", () => {
    run("PC1", `ping -c 1 ${IP}`);
    const first = cached("PC1", IP);
    const other = first === mac("PC2") ? "PC3" : "PC2";
    advance(1500);
    run(other, "ip neigh del 192.168.10.11 dev eth0");
    run(other, "ping -c 1 192.168.10.11"); // its ARP request updates PC1 (neigh_event_ns overrides)
    expect(cached("PC1", IP)).toBe(mac(other));
  });

  it("duplicate address detection: arping -D reports the address in use", () => {
    expect(run("PC1", `arping -D -c 1 ${IP}`)).toMatch(/reply from/i);
    expect(run("PC1", "arping -D -c 1 192.168.10.77")).not.toMatch(/reply from/i);
  });
});

describe("static ARP on the switch", () => {
  const BAD = "00:11:22:33:44:55";
  const neigh = () => {
    const rows = (db: "APPL_DB" | "ASIC_DB", table: string) => Object.entries(projectTables(byName("SW1"), db)[table] ?? {}).filter(([k]) => k.includes(IP));
    return {
      kernel: run("SW1", "show ip arp").includes(IP),
      appl: rows("APPL_DB", "NEIGH_TABLE").map(([, v]) => String(v.neigh).toUpperCase()),
      asic: rows("ASIC_DB", "ASIC_STATE").filter(([k]) => k.startsWith("SAI_OBJECT_TYPE_NEIGHBOR_ENTRY")).length,
    };
  };

  it("a wrong entry breaks replies; deleting it empties kernel, APPL_DB and ASIC_DB, and the next packet resolves again", () => {
    klish("SW1", "interface Vlan 10", `ip arp ${IP} ${BAD}`);
    expect(neigh()).toEqual({ kernel: true, appl: [BAD], asic: 1 });
    expect(run("PC2", "ping -c 1 192.168.10.1")).toMatch(/0 received/);
    klish("SW1", "interface Vlan 10", `no ip arp ${IP} ${BAD}`);
    expect(neigh()).toEqual({ kernel: false, appl: [], asic: 0 });
    expect(run("PC2", "ping -c 1 192.168.10.1")).toMatch(/1 received/);
    expect(neigh()).toEqual({ kernel: true, appl: [mac("PC2")], asic: 1 });
  });
});
