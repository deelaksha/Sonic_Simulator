/** Dynamic port breakout: the ports of the switch really change, for every reader. */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resetIds } from "../lib/engine";
import { resetMacCounter } from "../lib/models/factory";
import { setGrammar } from "../lib/sonic/grammar";
import { projectConfigDb } from "../lib/sonicdb/config-db";
import { projectAsicDb, projectCountersDb } from "../lib/sonicdb/asic-db";
import { portViews } from "../lib/switch3d/model";
import { S, advance, byName, out } from "./control-helpers";

beforeAll(() => setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8"))));

let sw = "";
const exec = (id: string, ...lines: string[]) => lines.map((l) => out(S().execCommand(id, l))).join("\n");
const clickOn = (id: string, ...cmds: string[]) => {
  S().execCommand(id, "exit");
  const r = exec(id, ...cmds);
  S().execCommand(id, "sonic-cli");
  return r;
};
const click = (...cmds: string[]) => clickOn(sw, ...cmds);
const klish = (...lines: string[]) => exec(sw, ...lines);
const spine = (name: string, portStep = 4, speedMbps = 100_000, ports = 4) => S().addDevice("switch", { x: 0, y: 0 }, ports, { name, hwsku: "NetworkLab-Spine-100G", portStep, speedMbps });
const dev = () => byName("SW1");
const names = () => dev().interfaces.filter((i) => !i.logical && !i.management).map((i) => i.name);
const port = (name: string, d = "SW1") => byName(d).interfaces.find((i) => i.name === name)!;
const BREAK = "config interface breakout Ethernet0 4x25G[10G] -y";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetIds();
  resetMacCounter(1);
  S().newLab();
  sw = spine("SW1");
});
afterEach(() => vi.useRealTimers());

describe("breakout of a 100G port", () => {
  it("replaces the port by four admin-down 25G ports with own lanes, MACs and chip objects", () => {
    const t = click(BREAK);
    expect(t).toContain("Running Breakout Mode : 1x100G[40G]");
    expect(t).toContain('"Ethernet3": "25000"');
    expect(t).toContain("Breakout process got successfully completed.");
    expect(names()).toEqual(["Ethernet0", "Ethernet1", "Ethernet2", "Ethernet3", "Ethernet4", "Ethernet8", "Ethernet12"]);
    const c = projectConfigDb(dev());
    expect(c.BREAKOUT_CFG.Ethernet0).toEqual({ brkout_mode: "4x25G[10G]" });
    expect(c.PORT.Ethernet2).toMatchObject({ admin_status: "down", alias: "etp1c", index: "1", lanes: "3", speed: "25000", subport: "3" });
    expect(c.PORT.Ethernet4).toMatchObject({ alias: "etp2", index: "2", lanes: "5,6,7,8", speed: "100000" });
    expect(new Set(dev().interfaces.map((i) => i.mac)).size).toBe(dev().interfaces.length);
    expect(Object.keys(projectAsicDb(dev()).ASIC_STATE).filter((k) => k.startsWith("SAI_OBJECT_TYPE_PORT:"))).toHaveLength(7);
    expect(Object.keys(projectCountersDb(dev()).COUNTERS_PORT_NAME_MAP[""])).toContain("Ethernet3");
    expect(portViews(dev(), S().network)).toHaveLength(7); // the hardware view lists the ports by itself
    expect(click("show interfaces breakout current-mode Ethernet0")).toContain("4x25G[10G]");
    expect(click("show interfaces breakout")).toContain('"child ports": "Ethernet0,Ethernet1,Ethernet2,Ethernet3"');
    expect(klish("show running-configuration")).toContain("interface breakout port 1/1 mode 4x25G");
  });

  it("the child ports carry real traffic in a VLAN", () => {
    click(BREAK, "config vlan add 10", ...[1, 2].flatMap((n) => [`config interface startup Ethernet${n}`, `config vlan member add -u 10 Ethernet${n}`]));
    const [a, b] = ["A", "B"].map((n, k) => {
      const pc = S().addDevice("pc", { x: 0, y: 0 });
      S().renameDevice(pc, n);
      S().setInterfaceIp(pc, `${pc}-if0`, `10.0.0.${k + 1}`, 24);
      S().connect(pc, `${pc}-if0`, sw, port(`Ethernet${k + 1}`).id);
      return pc;
    });
    expect(port("Ethernet1").operState).toBe("up");
    expect(exec(a, "ping -c 1 10.0.0.2")).toContain("1 received");
    expect(port("Ethernet1").statistics.rxFrames).toBeGreaterThan(0);
    expect(port("Ethernet2").statistics.txFrames).toBeGreaterThan(0);
    click("config interface shutdown Ethernet2");
    expect(exec(a, "ping -c 1 10.0.0.2")).toContain("0 received");
    expect(b).toBeTruthy();
  });

  it("keeps the cable on the first lane group; the link needs the same speed at both ends", () => {
    const s2 = spine("SW2");
    S().connect(sw, port("Ethernet0").id, s2, port("Ethernet0", "SW2").id);
    expect(port("Ethernet0").operState).toBe("up");
    click(BREAK, "config interface startup Ethernet0");
    expect(S().network.connections).toHaveLength(1);
    expect([port("Ethernet0").operState, port("Ethernet0", "SW2").operState]).toEqual(["down", "down"]);
    clickOn(s2, BREAK, "config interface startup Ethernet0");
    expect([port("Ethernet0").operState, port("Ethernet0", "SW2").operState]).toEqual(["up", "up"]);
    clickOn(s2, "config interface speed Ethernet0 10000");
    expect(port("Ethernet0").operState).toBe("down");
  });

  it("goes back to one port and takes the cable of a lane without a port out", () => {
    click(BREAK);
    const pc = S().addDevice("pc", { x: 0, y: 0 });
    S().connect(pc, `${pc}-if0`, sw, port("Ethernet2").id);
    const t = click("config interface breakout Ethernet0 1x100G[40G] -y");
    expect(t).toContain("(simulator) Cable Ethernet2");
    expect(names()).toEqual(["Ethernet0", "Ethernet4", "Ethernet8", "Ethernet12"]);
    expect(port("Ethernet0").speed).toBe(100_000);
    expect(projectConfigDb(dev()).PORT.Ethernet0).not.toHaveProperty("subport");
    expect(S().network.connections).toHaveLength(0);
    expect(dev().config.features?.["port-breakout"]).toEqual({});
  });
});

describe("refusals and dependencies", () => {
  it("refuses unknown modes, child ports, the mode in use and single-lane switches", () => {
    expect(click("config interface breakout Ethernet0 8x50G -y")).toContain("[ERROR] Target mode 8x50G is not available for the port Ethernet0");
    expect(click("config interface breakout Ethernet0 1x100G[40G] -y")).toContain("[WARNING] No action will be taken");
    click(BREAK);
    expect(click("config interface breakout Ethernet1 4x25G[10G] -y")).toContain("Ethernet1 interface is NOT present in BREAKOUT_CFG");
    const s2 = S().addDevice("switch", { x: 0, y: 0 }, 4);
    const t = clickOn(s2, BREAK);
    expect(t).toContain("[ERROR] Target mode 4x25G[10G] is not available");
    expect(t).toContain("one lane each");
  });

  it("lists every row that names the port, and with -f removes exactly those", () => {
    klish("configure terminal", "interface Ethernet 4", "mtu 9000", "end");
    click(
      "config vlan add 10", "config vlan member add 10 Ethernet0", "config vlan member add 10 Ethernet4",
      "config acl table add T1", "config acl bind T1 Ethernet0", "config acl bind T1 Ethernet4", "config sflow interface disable Ethernet0",
    );
    const t = click(BREAK);
    expect(t).toContain("Dependencies Exist. No further action will be taken");
    expect(t).toContain("VLAN_MEMBER|Vlan10|Ethernet0");
    expect(t).toContain("ACL_TABLE|T1");
    expect(names()).toHaveLength(4);
    expect(klish("show interface breakout dependencies port 1/1")).toContain("VLAN_MEMBER|Vlan10|Ethernet0");

    expect(click(`${BREAK} -f`)).toContain("successfully completed");
    const c = projectConfigDb(dev());
    expect(Object.keys(c.VLAN_MEMBER)).toEqual(["Vlan10|Ethernet4"]);
    expect(c.ACL_TABLE.T1.ports).toEqual(["Ethernet4"]);
    expect(c.PORT.Ethernet4.mtu).toBe("9000");
    expect(JSON.stringify({ ...c, PORT: 0, BREAKOUT_CFG: 0 })).not.toContain('Ethernet0"');
  });

  it("an IP address and a PortChannel membership are dependencies too", () => {
    click("config interface ip add Ethernet0 10.1.0.1/24");
    expect(click(BREAK)).toContain("INTERFACE|Ethernet0|10.1.0.1/24");
    click(`${BREAK} -f`);
    expect(dev().routingTable.some((r) => r.destination === "10.1.0.0")).toBe(false);
    click("config portchannel add PortChannel1", "config portchannel member add PortChannel1 Ethernet1");
    expect(click("config interface breakout Ethernet0 2x50G -y")).toContain("PORTCHANNEL_MEMBER|PortChannel1|Ethernet1");
    advance(2000);
    click("config interface breakout Ethernet0 2x50G -y -f");
    advance(2000);
    expect(names().slice(0, 3)).toEqual(["Ethernet0", "Ethernet2", "Ethernet4"]);
    expect(projectConfigDb(dev()).PORTCHANNEL_MEMBER ?? {}).toEqual({});
  });
});

describe("KLISH, 400G and persistence", () => {
  it("interface breakout port 1/1 mode 4x10G, show and the no form", () => {
    expect(klish("configure terminal", "interface breakout port 1/1 mode 4x10G", "end")).toContain("in-progress");
    expect(port("Ethernet3").speed).toBe(10_000);
    const t = klish("show interface breakout port 1/1");
    expect(t).toMatch(/1\/1\s+4x10G\s+Completed\s+Ethernet0/);
    expect(t).toContain("Ethernet3");
    expect(klish("show interface breakout modes")).toMatch(/1\/2\s+Ethernet4\s+1x100G, 1x40G, 2x50G, 4x25G, 4x10G/);
    expect(klish("configure terminal", "interface breakout port 1/1 mode 8x50G")).toContain('%Error: Invalid breakout mode "8x50G"');
    klish("interface Ethernet 1", "description x", "exit", "no interface breakout port 1/1", "end");
    expect(names()).toHaveLength(4);
    expect(klish("show interface breakout")).toContain("No port breakout configured");
  });

  it("an 8-lane 400G cage splits by two lanes", () => {
    const s3 = spine("SW3", 8, 400_000);
    clickOn(s3, "config interface breakout Ethernet8 4x100G[50G] -y");
    expect(projectConfigDb(byName("SW3")).PORT).toMatchObject({ Ethernet10: { lanes: "11,12", alias: "etp2b", speed: "100000" }, Ethernet16: { alias: "etp3" } });
  });

  it("config save/reload, undo and export/import keep the ports", () => {
    click(BREAK, "config interface startup Ethernet2", "config save -y", "config interface breakout Ethernet0 1x100G[40G] -y -f");
    expect(names()).toHaveLength(4);
    click("config reload -y");
    expect(names()).toContain("Ethernet3");
    expect(port("Ethernet2")).toMatchObject({ adminState: "up", subport: 3, speed: 25_000 });
    click("config interface breakout Ethernet0 1x100G[40G] -y -f", "config save -y", BREAK);
    const pc = S().addDevice("pc", { x: 0, y: 0 });
    S().connect(pc, `${pc}-if0`, sw, port("Ethernet1").id);
    click("config reload -y");
    expect(names()).toHaveLength(4);
    expect(port("Ethernet0").subport).toBeUndefined();
    expect(S().network.connections).toHaveLength(0);
  });
});
