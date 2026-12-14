import "../lib/commands/sonic-cli/features";
import { beforeEach, expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { configFlows, objectNames } from "../lib/sonicdb/flow";
import { keyspace } from "../lib/sonicdb/project";

const S = () => useLabStore.getState();
let s = "", pc = "";
const sh = (line: string) => S().execCommand(s, line);
const last = () => {
  const c = S().configChanges.filter((x) => x.effects).at(-1)!;
  return { change: c, ...configFlows(c.effects!, c.via!) };
};
const step = (f: ReturnType<typeof last>["flows"][number], id: string) => f.steps.find((x) => x.id === id);
const keys = (f: ReturnType<typeof last>["flows"][number], id: string) => step(f, id)!.changes.map((c) => `${c.op} ${c.key}`);

beforeEach(() => {
  S().newLab();
  [pc, s] = [S().addDevice("pc"), S().addDevice("switch", undefined, 4)];
  S().connect(pc, `${pc}-if0`, s, `${s}-if0`);
});

it("a VLAN from KLISH goes CONFIG_DB, vlanmgrd, APPL_DB, portsorch, ASIC_DB, syncd, chip, and deleting it goes the same way", () => {
  sh("configure terminal");
  sh("interface Vlan 10");
  const { change, flows } = last();
  expect(change).toMatchObject({ via: "klish", command: "interface Vlan 10" });
  const vlan = flows.find((f) => f.name === "VLAN")!;
  expect(vlan.steps.map((x) => x.id)).toEqual(["cli", "config", "daemon", "appl", "orch", "asic", "syncd", "chip", "state"]);
  expect(keys(vlan, "config")).toContain("added VLAN|Vlan10");
  expect(keys(vlan, "appl")).toContain("added VLAN_TABLE:Vlan10");
  expect(keys(vlan, "asic")).toContain("added ASIC_STATE:SAI_OBJECT_TYPE_VLAN:oid:0x2600000000000a");
  expect(step(vlan, "syncd")!.what).toMatch(/create vlan/);
  expect(keys(vlan, "chip")).toContain("added VLAN|10");
  sh("exit");
  sh("no interface Vlan 10");
  const gone = last().flows.find((f) => f.name === "VLAN")!;
  expect(step(gone, "syncd")!.what).toMatch(/remove vlan/);
  expect(keys(gone, "chip")).toContain("removed VLAN|10");
});

it("an ACL has no APPL_DB step, and a Click command does not go through the management framework", () => {
  sh("configure terminal");
  sh("ip access-list A");
  sh("seq 10 permit icmp any any");
  const acl = last().flows.find((f) => f.name === "ACL")!;
  expect(acl.steps.map((x) => x.id)).not.toContain("appl");
  expect(keys(acl, "asic").some((k) => /ACL_ENTRY/.test(k))).toBe(true);
  for (const l of ["exit", "exit", "exit"]) sh(l);
  sh("sudo config vlan add 20");
  expect(last().change.via).toBe("click");
  expect(last().flows[0].steps[0].what).toMatch(/not used/);
});

it("a service of the switch's own Linux never reaches orchagent", () => {
  for (const l of ["exit", "sudo config ntp add 10.0.0.9"]) sh(l);
  const f = last().flows[0];
  expect(f.steps.map((x) => x.id)).toEqual(["cli", "config", "daemon"]);
  expect(f.note).toMatch(/never gets to/);
});

it("keeps what a command did for the last 40 commands only, and nothing for hosts", () => {
  sh("configure terminal");
  for (let v = 100; v < 145; v++) sh(`interface Vlan ${v}`), sh("exit");
  expect(S().configChanges.filter((c) => c.effects)).toHaveLength(40);
  S().execCommand(pc, "ip addr add 10.1.1.1/24 dev eth0");
  expect(S().configChanges.at(-1)!.effects).toBeUndefined();
});

it("gives every object ID of a small configuration a name", () => {
  S().runCliScript(s, ["configure terminal", "interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "ip route 10.5.0.0/16 10.0.10.1", "end"]);
  const d = S().network.devices[s];
  const names = objectNames(d);
  expect(names.get("oid:0x2600000000000a")).toBe("Vlan10");
  expect([...names.values()]).toEqual(expect.arrayContaining(["Ethernet0", "bridge port of Ethernet0", "router interface Vlan10", "next hop 10.0.10.1"]));
  const ids = [...keyspace(d, "ASIC_DB").values()].flatMap((v) => Object.values(v)).flatMap((v) => v.match(/oid:0x[0-9a-f]+/g) ?? []);
  expect([...new Set(ids)].filter((i) => !names.has(i))).toEqual([]);
});
