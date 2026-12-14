/** KLISH and Click must accept what the device accepts, reject the rest, and act on it. */
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "fs";
import { setGrammar, checkLine, expandLine, helpFor, completeFor } from "../lib/sonic/grammar";
import { cliPrompt } from "../lib/commands/sonic-cli";
import { S, byName, out } from "./control-helpers";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));

const sw = () => byName("SW1");
/** Type lines at SW1's prompt; returns the output of the last one. */
const type = (...lines: string[]): string => lines.map((l) => out(S().execCommand(sw().id, l) as never)).at(-1)!;
const prompt = () => cliPrompt(S().cliMode[sw().id] ?? ["exec"], "sw1");
const INVALID = 'Invalid input detected at "^" marker';

beforeEach(() => S().loadFeatureLab("lan"));

describe("output filters", () => {
  it("KLISH: grep, except, find, no-more, chained, with ignore-case", () => {
    expect(type("show ip route | no-more")).toBe(type("show ip route"));
    const rows = type("show running-configuration | grep vlan").split("\n");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((r) => r.includes("vlan"))).toBe(true);
    expect(type("show running-configuration | grep VLAN")).toBe("");
    expect(type("show running-configuration | grep VLAN ignore-case")).toMatch(/vlan/i);
    expect(type("show running-configuration | except vlan | grep vlan")).toBe("");
    expect(type("show running-configuration | find interface").split("\n")[0]).toMatch(/interface/);
    expect(type("show running-configuration | save x.txt")).toMatch(/not saved/);
    expect(type("show interface Ethernet 0 | no-more")).toMatch(/^Ethernet0 is up/m);
  });

  it("KLISH: a filter that is not one gets the caret under it; an error is never filtered away", () => {
    const [caret, text] = type("show ip route | banana").split("\n");
    expect(caret.indexOf("^")).toBe(`${prompt()} show ip route | `.length);
    expect(text).toContain(INVALID);
    expect(type("show ip route | grep")).toMatch(/not completed/);
    expect(type("show frobnicate | no-more")).toContain(INVALID);
    expect(type("configure terminal", "hostname x | grep y")).toContain(INVALID);
    expect(sw().config.hostname).not.toBe("x");
  });

  it("KLISH: ? and Tab after the pipe", () => {
    const toks = (l: string) => helpFor("enable-view", l).map((c) => c.token);
    expect(toks("show ip route ")).toEqual(expect.arrayContaining(["|", "<cr>"]));
    expect(toks("show ip route | ")).toEqual(["except", "find", "grep", "no-more", "save"]);
    expect(completeFor("enable-view", "show ip route | g").completed).toBe("grep");
  });

  it("Linux shell: grep options, head, tail, wc -l", () => {
    type("exit");
    const all = type("show interfaces status").split("\n");
    expect(type("show interfaces status | grep Ethernet0").split("\n")).toEqual(all.filter((r) => r.includes("Ethernet0")));
    expect(type("show interfaces status | grep -iv ethernet").split("\n")).toEqual(all.filter((r) => !/ethernet/i.test(r)));
    expect(type("show interfaces status | grep -c Ethernet")).toBe(String(all.filter((r) => /Ethernet/.test(r)).length));
    expect(type("show interfaces status | grep -E 'Ethernet(0|1) '").split("\n")).toEqual(all.filter((r) => /Ethernet(0|1) /.test(r)));
    expect(type("show interfaces status | grep 'Ethernet0\\|Ethernet1'").split("\n")).toEqual(all.filter((r) => /Ethernet0|Ethernet1/.test(r)));
    const i = all.findIndex((r) => r.includes("Ethernet0"));
    expect(type("show interfaces status | grep -A1 -B 1 Ethernet0").split("\n")).toEqual(all.slice(i - 1, i + 2));
    expect(type("show interfaces status | head -2").split("\n")).toEqual(all.slice(0, 2));
    expect(type("show interfaces status | tail -n 1")).toBe(all.at(-1));
    expect(type("show interfaces status | wc -l")).toBe(String(all.length));
    expect(type("show interfaces status | awk x")).toMatch(/awk: not available/);
    expect(type("frobnicate | grep x")).toMatch(/command not found/);
    expect(type("sonic-db-cli CONFIG_DB exists VLAN|Vlan10")).toMatch(/1|True/); // a | inside a word is a key, not a pipe
  });
});

describe("a line is checked against the device grammar, parameters included", () => {
  it("rejects what no parameter allows, with the caret under the first bad word", () => {
    type("configure terminal");
    for (const [line, bad] of [["router banana", "banana"], ["router isis 1", "isis"], ["spanning-tree banana split", "banana"], ["ip name-server source-interface banana", "banana"]]) {
      const [caret, text] = type(line).split("\n");
      expect(caret.indexOf("^"), line).toBe(`${prompt()} ${line}`.indexOf(bad));
      expect(text, line).toContain(INVALID);
    }
    expect(type("do show running-configuration")).not.toMatch(/banana|isis/);
    expect(type("ip name-server source-interface")).toMatch(/not completed/);
    expect(type("ip")).toBe(""); // a bare keyword does nothing
    expect(type("route-map R permit 70000")).toMatch(/Value out of range\(1\.\.65535\)/);
  });

  it("follows the nesting of the device's XML", () => {
    const ok = (view: string, l: string) => checkLine(view, l).ok;
    expect(ok("configure-view", "interface PortChannel 1 min-links 2 mode active")).toBe(true); // any order
    expect(ok("configure-view", "interface PortChannel 1 mode banana")).toBe(false);
    expect(ok("configure-view", "interface Ethernet 0 mode active")).toBe(false); // an option of PortChannel
    expect(ok("configure-view", "interface range Ethernet 0-1,3")).toBe(true);
    expect(ok("enable-view", "show interface Ethernet 0")).toBe(true);
    expect(ok("enable-view", "show interface Ethernet0")).toBe(true);
    expect(checkLine("configure-view", "no interface Vlan").incomplete).toBe(true);
  });

  it("abbreviated keywords work when they have one meaning", () => {
    expect(expandLine("enable-view", "show run interface Ethernet 0")).toBe("show running-configuration interface Ethernet 0");
    type("conf t", "interface Ethernet 0", "shut");
    expect(sw().interfaces.find((i) => i.name === "Ethernet0")!.adminState).toBe("down");
    type("no shut");
    expect(sw().interfaces.find((i) => i.name === "Ethernet0")!.adminState).toBe("up");
  });

  it("a command of the enclosing mode works inside a sub-mode", () => {
    type("configure terminal", "interface Ethernet 0", "interface Ethernet 1");
    expect(prompt()).toBe("sw1(config-if-Ethernet1)#");
    type("ip route 9.9.9.0/24 10.0.0.2");
    expect(prompt()).toBe("sw1(config-if-Ethernet1)#");
    expect(type("do show ip route")).toContain("9.9.9.0/24");
  });
});

describe("interface range", () => {
  const port = (n: string) => sw().interfaces.find((i) => i.name === n);

  it("applies a command to every member and names the ones that refuse it", () => {
    type("configure terminal");
    expect(type("interface range Ethernet 0-1,3")).toMatch(/only existing interfaces/);
    expect(prompt()).toBe("sw1(config-if-range-eth**)#");
    type("shutdown", "mtu 9000");
    expect(["Ethernet0", "Ethernet1", "Ethernet2", "Ethernet3"].map((n) => [port(n)!.adminState, port(n)!.mtu])).toEqual([["down", 9000], ["down", 9000], ["up", undefined], ["down", 9000]]);
    expect(type("channel-group 77")).toMatch(/%Error: Interface: Ethernet0[\s\S]*%Error: Interface: Ethernet3/);
    expect(type("banana")).toContain(INVALID);
    type("exit");
    expect(prompt()).toBe("sw1(config)#");
  });

  it("Vlan and PortChannel: existing ones only, unless created; no interface Vlan 30-31", () => {
    type("configure terminal");
    expect(type("interface range Vlan 30-31")).toMatch(/No interface exist in given range/);
    expect(prompt()).toBe("sw1(config)#");
    type("interface range create Vlan 30-31");
    expect(prompt()).toBe("sw1(config-if-range-vl**)#");
    type("mtu 2000", "exit");
    expect([port("Vlan30")!.mtu, port("Vlan31")!.mtu]).toEqual([2000, 2000]);
    type("interface range create PortChannel 5-6 mode on min-links 1");
    expect(type("do show PortChannel summary")).toMatch(/PortChannel5[\s\S]*PortChannel6/);
    type("exit", "no interface Vlan 30-31");
    expect([port("Vlan30"), port("Vlan31")]).toEqual([undefined, undefined]);
    expect(sw().config.vlans!.map((v) => v.id)).not.toContain(30);
  });
});
