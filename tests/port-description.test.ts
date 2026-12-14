/** `description` of an interface: one field of the device model, seen by every reader. */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resetIds } from "../lib/engine";
import { resetMacCounter } from "../lib/models/factory";
import { setGrammar } from "../lib/sonic/grammar";
import { projectConfigDb } from "../lib/sonicdb/config-db";
import { projectApplDb } from "../lib/sonicdb/appl-state-db";
import { buildLldpdu, parseLldpdu } from "../lib/protocols/lldp-daemon";
import { buildMib } from "../lib/protocols/snmp-mib";
import { S, byName, out } from "./control-helpers";

beforeAll(() => setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8"))));

let sw = "";
const klish = (...lines: string[]) => lines.map((l) => out(S().execCommand(sw, l))).join("\n");
const click = (cmd: string) => {
  S().execCommand(sw, "exit");
  const r = out(S().execCommand(sw, cmd));
  S().execCommand(sw, "sonic-cli");
  return r;
};
const port = (name = "Ethernet0") => byName("SW1").interfaces.find((i) => i.name === name)!;
const text = (v: unknown) => String.fromCharCode(...(v as { value: number[] }).value);
const ifAlias = (name: string) => {
  const rt = { startedAt: 0, applied: { contact: "", location: "", authTraps: false }, stats: {} } as never;
  const rows = buildMib(byName("SW1"), rt, 1000);
  const row = rows.find((r) => r.oid.join(".").startsWith("1.3.6.1.2.1.31.1.1.1.1.") && text(r.value) === name)!;
  const idx = row.oid[row.oid.length - 1];
  return text(rows.find((r) => r.oid.join(".") === `1.3.6.1.2.1.31.1.1.1.18.${idx}`)!.value);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetIds();
  resetMacCounter(1);
  S().newLab();
  sw = S().addDevice("switch", { x: 0, y: 0 }, 4);
  klish("configure terminal", "interface Ethernet 0", 'description "Link to spine 1"', "end");
});
afterEach(() => vi.useRealTimers());

describe("interface description", () => {
  it("is stored silently and shown by KLISH, Click and the running configuration", () => {
    expect(port().description).toBe("Link to spine 1");
    expect(klish("show interface Ethernet 0")).toContain("Description: Link to spine 1");
    expect(klish("show interface description")).toMatch(/Ethernet0\s+up\s+down\s+Link to spine 1/);
    expect(klish("show interface status")).toMatch(/Ethernet0\s+Link to spine 1/);
    expect(klish("show running-configuration")).toContain('description "Link to spine 1"');
    const t = click("show interfaces description");
    expect(t).toMatch(/Ethernet0 .*Link to spine 1/);
    expect(t).toMatch(/Ethernet1 .*N\/A/);
  });

  it("reaches CONFIG_DB, APPL_DB, SNMP ifAlias and the LLDP Port Description TLV", () => {
    const d = byName("SW1");
    expect(projectConfigDb(d).PORT.Ethernet0.description).toBe("Link to spine 1");
    expect(projectApplDb(d).PORT_TABLE.Ethernet0.description).toBe("Link to spine 1");
    expect(projectConfigDb(d).PORT.Ethernet1).not.toHaveProperty("description");
    expect(ifAlias("Ethernet0")).toBe("Link to spine 1");
    expect(ifAlias("Ethernet1")).toBe("");
    const descr = (n: string) => JSON.stringify(parseLldpdu(buildLldpdu(d, port(n)))!.nb);
    expect(descr("Ethernet0")).toContain('"portDescr":"Link to spine 1"');
    expect(descr("Ethernet1")).toContain('"portDescr":"Ethernet1"');
  });

  it("works on VLAN, PortChannel, loopback and management interfaces", () => {
    klish("configure terminal", "interface Vlan 10", "description users", "exit", "interface Loopback 0", "description router id", "exit", "interface PortChannel 5", "description to-core", "exit", "interface Management 0", "description oob", "end");
    const c = projectConfigDb(byName("SW1"));
    expect(c.VLAN.Vlan10.description).toBe("users");
    expect(c.LOOPBACK.Loopback0.description).toBe("router id");
    expect(c.PORTCHANNEL.PortChannel5.description).toBe("to-core");
    expect(c.MGMT_PORT.eth0.description).toBe("oob");
  });

  it("is removed everywhere by `no description`, and rejects bad input", () => {
    klish("configure terminal", "interface Ethernet 0");
    expect(klish("description")).toContain("Error");
    expect(klish(`description ${"x".repeat(256)}`)).toContain("%Error");
    expect(port().description).toBe("Link to spine 1");
    klish("no description", "end");
    expect(port().description).toBeUndefined();
    expect(projectConfigDb(byName("SW1")).PORT.Ethernet0).not.toHaveProperty("description");
    expect(ifAlias("Ethernet0")).toBe("");
    expect(klish("show running-configuration")).not.toContain("spine 1");
  });

  it("survives config save and reload; an unsaved one does not", () => {
    click("config save -y");
    klish("configure terminal", "interface Ethernet 0", "description other", "exit", "interface Ethernet 1", "description unsaved", "end");
    click("config reload -y");
    expect(port().description).toBe("Link to spine 1");
    expect(port("Ethernet1").description).toBeUndefined();
  });
});
