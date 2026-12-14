import "../lib/commands/sonic-cli/features";
import { expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { entriesUsed, propagation } from "../lib/sonicdb/explain";

const S = () => useLabStore.getState();

it("shows a change in every database, and the entries a routed packet used", () => {
  S().newLab();
  const [a, b, s] = [S().addDevice("pc"), S().addDevice("pc"), S().addDevice("switch", undefined, 4)];
  for (const [d, n, i] of [[a, 10, 0], [b, 20, 1]] as const) {
    S().setInterfaceIp(d, `${d}-if0`, `10.0.${n}.1`, 24);
    S().setDefaultGateway(d, `10.0.${n}.254`);
    S().connect(d, `${d}-if0`, s, `${s}-if${i}`);
  }
  S().runCliScript(s, ["configure terminal", "interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Ethernet 0", "switchport access Vlan 10", "end"]);
  S().runCliScript(s, ["configure terminal", "interface Ethernet 1", "ip address 10.0.20.254/24", "end"]);
  const rows = propagation(S().past.at(-1)!.devices[s], S().network.devices[s]); // the last undo step = the last change
  const has = (db: string, re: RegExp) => rows.some((r) => r.db === db && r.op === "added" && re.test(r.key));
  expect(has("CONFIG_DB", /^INTERFACE\|Ethernet1\|10\.0\.20\.254\/24$/)).toBe(true);
  expect(has("APPL_DB", /^ROUTE_TABLE:10\.0\.20\.0\/24$/)).toBe(true);
  expect(has("ASIC_DB", /ROUTE_ENTRY.*10\.0\.20\.0\/24/)).toBe(true);
  expect(rows.some((r) => /Vlan10/.test(r.key))).toBe(false); // the earlier change is not mixed in

  S().execCommand(a, "ping -c 1 10.0.20.1");
  const used = entriesUsed(S().network.devices[s], S().events);
  expect(used.map((u) => u.title.split(" ")[0])).toEqual(expect.arrayContaining(["Route", "Neighbour", "MAC"]));
  for (const u of used) for (const w of u.where) expect(w.entry, `${u.title} / ${w.name}`).toBeTruthy();
});

it("undo and redo step through cables, names and configuration one at a time", () => {
  S().newLab();
  const s = S().addDevice("switch", undefined, 4);
  S().renameDevice(s, "Leaf1");
  S().execCommand(s, "configure terminal");
  S().execCommand(s, "interface Vlan 30");
  const vlans = () => (S().network.devices[s]?.config.vlans ?? []).map((v) => v.id);
  expect(vlans()).toContain(30);
  S().undo();
  expect(vlans()).not.toContain(30);
  expect(S().network.devices[s].name).toBe("Leaf1");
  S().undo();
  S().undo();
  expect(S().network.devices).toEqual({});
  S().undo(); // nothing left: no effect
  S().redo();
  S().redo();
  S().redo();
  expect(vlans()).toContain(30);
});
