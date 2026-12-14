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

describe("argument fixes", () => {
  const feature = (name: string) => JSON.stringify(sw().config.features?.[name] ?? null);

  it("qos maps take lists and ranges, and delete them again", () => {
    type("configure terminal", "qos map dscp-tc m1");
    expect(type("dscp 0,1,8-10 traffic-class 1")).not.toMatch(/Error/);
    const entries = () => ((sw().config.features!.qos as { dscpTcMaps: { name: string; entries: Record<string, number> }[] }).dscpTcMaps.find((m) => m.name === "m1")!.entries);
    expect(JSON.stringify(entries())).toContain("10");
    const all = JSON.stringify(entries());
    type("no dscp 8-10");
    expect(JSON.stringify(entries()).length).toBeLessThan(all.length);
    expect(type("dscp 64 traffic-class 1")).toMatch(/Error|out of range/);
  });

  it("ip name-server takes IPv6 and says that lookups stay on IPv4", () => {
    type("configure terminal");
    expect(type("ip name-server 2001:db8::53")).toContain("over IPv4 only");
    expect(feature("dns")).toContain("2001:db8::53");
    expect(type("ip name-server 2001:db8::zz")).toContain("invalid nameserver ip address");
    type("no ip name-server 2001:db8::53");
    expect(feature("dns")).not.toContain("2001:db8::53");
  });

  it("words that the mode does not have are refused", () => {
    type("configure terminal");
    expect(type("bfd xyz")).toContain(INVALID);
    type("router ospf");
    expect(type("redistribute ospf")).toContain(INVALID);
    expect(type("redistribute static")).not.toContain("Error");
    type("exit", "router bgp 65001");
    expect(type("network 2001:db8::/64")).toContain(INVALID);
    type("exit", "interface Ethernet 5");
    for (const l of ["vrrp default priority 100", "no vrrp default priority", "vrrp 10 ip 10.4.4.100", "vrrp autoconfigure"]) expect(type(l)).toContain(INVALID);
    expect(feature("vrrp")).not.toContain("10");
  });

  it("ip vrf ... nht is kept, with the note that nothing acts on it", () => {
    type("configure terminal", "ip vrf Vrf1");
    expect(type("ip vrf Vrf1 nht resolve-via-default")).toContain("saved, but not simulated");
  });

  it("CoPP: no police / no set clear the field", () => {
    type("configure terminal", "copp-action grp1", "police cir 500 cbs 600", "set trap-queue 4");
    expect(feature("copp")).toContain('"cir":500');
    expect(type("no police cbs")).toBe("");
    expect(feature("copp")).not.toContain('"cbs"');
    type("no police", "no set trap-queue");
    expect(feature("copp")).not.toMatch(/"cir"|trapQueue/);
    expect(type("police pir 8000")).toContain(INVALID);
  });

  it.each([
    ["config interface vrrp ip remove", "<interface_name>"],
    ["config interface vrrp ip add Ethernet5", "<vrrp_id>"],
    ["config interface vrrp track_interface remove Ethernet5 10", "<track_interface>"],
    ["config interface vrrp6 remove", "<interface_name>"],
    ["config interface vrrp6 ipv6 remove Ethernet5 10", "<ipv6_addr>"],
    ["config interface vrrp6 track_interface add", "<interface_name>"],
    ["config interface vrrp pre_empt Ethernet5 10", "<mode>"],
  ])("Click: %s → Missing argument", (cmd, arg) => {
    if ((S().cliMode[sw().id] ?? ["exec"]).length) type("exit");
    const t = type(cmd);
    expect(t).toContain(`Usage: ${cmd.split(" ").filter((w) => !/^(Ethernet\d+|\d+)$/.test(w)).join(" ")} [OPTIONS] <interface_name> <vrrp_id>`);
    expect(t).toContain(`Missing argument "${arg}"`);
    expect(t).not.toContain("undefined");
  });
});

describe("KLISH never shows a Click usage line for a line it cannot parse", () => {
  it.each([
    [["interface Ethernet 5"], "no ip address 10.0.0.1"],
    [["router bgp 65001"], "neighbor 192.168.1.2 poll-interval 120"],
    [[], "route-map RM in"],
    [["copp-action g1"], "police cir 1000 cbs 1000 pir 2000"],
  ])("%j %s", (enter, cmd) => {
    type("configure terminal", ...enter);
    const t = type(cmd);
    expect(t).toMatch(/Invalid input detected|not completed/);
    expect(t).not.toMatch(/Usage|config /);
  });
});

describe("KLISH: the forms with fewer or more words do what the device does", () => {
  it("no ip address / no ipv6 address without a value remove every address; eui-64 builds the address", () => {
    const e5 = () => sw().interfaces.find((i) => i.name === port5)!;
    const port5 = sw().interfaces.filter((i) => /^Ethernet/.test(i.name)).at(-1)!.name;
    const n = port5.replace("Ethernet", "");
    type("configure terminal", `interface Ethernet ${n}`, "no switchport access Vlan", "no ip address", "ip address 10.9.9.1/24", "ipv6 address 2001:db8:9::/64 eui-64");
    expect(e5().ipv4).toEqual([{ address: "10.9.9.1", prefix: 24 }]);
    const global = () => e5().ipv6.filter((a) => !a.address.startsWith("fe80"));
    expect(global()).toHaveLength(1);
    expect(global()[0].address).toMatch(/^2001:db8:9::?[0-9a-f:]*ff:fe/);
    expect(type("ipv6 address 2001:db8:9::/48 eui-64")).toContain("/64");
    expect(type("no ip address")).not.toMatch(/Error|Usage/);
    type("no ipv6 address");
    expect(e5().ipv4).toEqual([]);
    expect(global()).toEqual([]);
  });

  it("refuses a VRF, a community or a next-hop option that cannot be", () => {
    type("configure terminal");
    expect(type("ntp vrf NoSuchVrf")).toContain("does not exist");
    expect(type("ip vrf Vrf1234567890123")).toContain(INVALID);
    type("route-map RM permit 10");
    expect(type("set community 65536:1")).toContain(INVALID);
    expect(type("set ip next-hop 10.1.1.1 priority 50")).toContain(INVALID);
    expect(type("set community 65001:100 no-export")).not.toContain("Error");
    type("exit", "router bgp 65001");
    expect(type("timers connect 5")).toContain(INVALID);
    expect(type("network 10.0.0.0/24 area 0")).toContain(INVALID);
  });
});

describe("KLISH wording for what the lab does not do", () => {
  it("a refused value names no Click command", () => {
    type("configure terminal", "interface Ethernet 2");
    const t = type("ip vrf forwarding VrfNope");
    expect(t).toMatch(/^% Error: VRF VrfNope does not exist/);
  });

  it("IPv6 and VRF forms of BFD and NTP are kept with a note", () => {
    type("configure terminal");
    expect(type("ntp server 2001:db8::1")).toContain("not simulated");
    type("bfd");
    expect(type("peer 172.16.1.1 vrf Vrf1")).toContain("not simulated");
    expect(type("detect-multiplier 5")).toContain("not simulated");
    type("exit");
    expect(type("peer 172.16.1.2 vrf default")).not.toMatch(/not simulated|Error/);
    expect(JSON.stringify(sw().config.features!.bfd)).toContain("172.16.1.2");
    type("exit", "exit", "router bgp 65001", "neighbor 2001:db8::9");
    expect(type("bfd")).toContain("BFD sessions run over IPv4 only");
    expect(type("update-source interface Loopback 77")).not.toContain("Error");
  });
});
