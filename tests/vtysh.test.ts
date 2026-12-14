/** vtysh: matching, modes and errors as FRR does them, IS-IS configuration, passed-through show commands. */
import "../lib/commands/sonic-cli/features";
import { readFileSync } from "fs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { vtysh } from "../lib/labs/isis-lab";
import { runSonicCli, cliPrompt } from "../lib/commands/sonic-cli";
import { setGrammar } from "../lib/sonic/grammar";
import { Simulation } from "../lib/engine";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

const bash = (name: string, cmd: string) => {
  const id = byName(name).id;
  if (byName(name).type === "switch" && (S().cliMode[id] ?? ["exec"]).length) S().execCommand(id, "exit");
  return out(S().execCommand(id, cmd));
};
const v = (...lines: string[]) => bash("S1", vtysh(lines));
const conf = (...lines: string[]) => v("configure terminal", ...lines);
const runCfg = () => v("show running-config");
const isis = () => byName("S1").config.features?.isis;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetAll();
  S().loadFeatureLab("ospf"); // no IS-IS configured here
});
afterEach(() => vi.useRealTimers());

describe("vtysh -c", () => {
  it("exists on switches and routers only; without -c it is a session", () => {
    expect(bash("H1", "vtysh -c 'show ip route'")).toContain("vtysh: command not found");
    expect(bash("S1", "vtysh")).toContain("Hello, this is FRRouting.");
    expect(bash("S1", "vtysh -c")).toBe("vtysh: option requires an argument -- 'c'");
    expect(bash("S1", "sudo vtysh -c 'show ip route'")).toContain("IPv4 unicast VRF default:");
  });

  it("show commands of other daemons print what their renderers print; keywords may be shortened", () => {
    advance(15_000);
    expect(v("show ip ospf neighbor")).toBe(bash("S1", "show ip ospf neighbor"));
    expect(v("sh ip ospf nei")).toContain("Full/");
    expect(v("show ip route")).toBe(bash("S1", "show ip route"));
    expect(v("show ip route ospf")).toContain("O>* 192.168.3.0/24");
    expect(v("show ip route ospf")).not.toMatch(/^C>/m);
    expect(v("show ip route ospf")).toMatch(/^O {3}10\.0\.12\.0\/30/m); // connected wins: in the RIB, not selected
    expect(v("show ip route 192.168.3.0/24")).toContain("192.168.3.0/24");
    expect(v("show bfd peers")).toContain("BFD Peers:");
    expect(v("show bgp summary")).toBe(bash("S1", "show bgp summary"));
  });

  it("errors are FRR's, and a failing command ends the run", () => {
    expect(v("show frobnicate")).toBe("% Unknown command: show frobnicate");
    expect(v("show ip")).toBe("% Command incomplete: show ip");
    expect(v("show ip route 10.0.0.0/40")).toBe("% Unknown command: show ip route 10.0.0.0/40");
    expect(conf("router isis 1", "is-type level-1-")).toBe("");
    expect(conf("router isis 1", "is-type level")).toContain("% Unknown command: is-type level");
    expect(conf("no router isis 9")).toBe("ISIS area 9 not found.");
    expect(conf("router isis 1", "bogus", "net 49.0001.0000.0000.0001.00")).toMatch(/^% Unknown command: bogus/);
    expect(runCfg()).not.toContain(" net ");
  });

  it("other protocols are not configured here, and say so", () => {
    expect(conf("router ospf")).toMatch(/^% Unknown command: router ospf\n\(in the simulator vtysh configures IS-IS only/);
  });

  it("show needs `do` in a configuration mode; end and exit walk the modes", () => {
    expect(conf("show isis summary")).toContain("% Unknown command");
    expect(conf("router isis 1", "do show isis summary")).toContain("Area 1:");
    expect(conf("interface Ethernet0", "exit", "router isis 1", "end", "show isis summary")).toContain("Area 1:");
    // A command of the parent node is found from a child node (vtysh walks up).
    expect(conf("interface Ethernet0", "router isis 1", "net 49.0001.0000.0000.0001.00")).toBe("");
    expect(runCfg()).toContain("router isis 1\n net 49.0001.0000.0000.0001.00\nexit");
  });
});

describe("IS-IS configuration", () => {
  it("every command shows in running-config, defaults do not, and `no` removes all of it", () => {
    conf("router isis CORE", "net 49.0001.0000.0000.0001.00", "is-type level-1-2", "metric-style transition", "set-overload-bit", "lsp-gen-interval 5", "area-password md5 a1", "domain-password clear d1 authenticate snp validate", "default-information originate ipv4 level-2 always metric 5", "redistribute ipv4 connected level-1", "redistribute ipv4 static level-2 metric 9", "log-adjacency-changes");
    conf("interface Ethernet0", "ip router isis CORE", "isis circuit-type level-2-only", "isis network point-to-point", "isis metric 20", "isis metric level-1 30", "isis hello-interval 3", "isis hello-multiplier 4", "isis priority 10", "isis passive", "isis password clear x1", "isis csnp-interval 20 level-2", "isis psnp-interval 4", "isis hello padding during-adjacency-formation", "no isis three-way-handshake");
    expect(runCfg()).toContain(
      ["interface Ethernet0", " ip router isis CORE", " isis circuit-type level-2-only", " isis csnp-interval 10 level-1", " isis csnp-interval 20 level-2", " isis psnp-interval 4", " isis hello padding during-adjacency-formation", " isis hello-multiplier 4", " isis metric level-1 30", " isis metric level-2 20", " isis priority 10", " isis network point-to-point", " isis passive", " isis password clear x1", " no isis three-way-handshake", "exit"].join("\n"),
    );
    expect(runCfg()).toContain(
      ["router isis CORE", " net 49.0001.0000.0000.0001.00", " set-overload-bit", " metric-style transition", " lsp-timers gen-interval 5 refresh-interval 900 max-lifetime 1200", " area-password md5 a1", " domain-password clear d1 authenticate snp validate", " default-information originate ipv4 level-2 always metric 5", " redistribute ipv4 connected level-1", " redistribute ipv4 static level-2 metric 9", " log-adjacency-changes", "exit"].join("\n"),
    );
    // What vtysh prints can be typed back.
    const lines = runCfg().split("\n").filter((l) => !/^(Building|Current|frr |hostname|log |service|end|\(|!|$)/.test(l)).map((l) => l.trim().replace(/^lsp-timers gen-interval (\d+) .*/, "lsp-gen-interval $1"));
    const before = runCfg();
    conf("no router isis CORE", "interface Ethernet0", "no ip router isis CORE");
    expect(isis()).toBeUndefined();
    expect(conf(...lines)).toBe("");
    expect(runCfg()).toBe(before);

    conf("router isis CORE", "no net 49.0001.0000.0000.0001.00", "no metric-style", "no set-overload-bit", "no lsp-gen-interval", "no area-password", "no domain-password", "no default-information originate ipv4 level-2", "no redistribute ipv4 connected level-1", "no redistribute ipv4 static level-2", "no log-adjacency-changes");
    conf("interface Ethernet0", "no isis circuit-type", "no isis network point-to-point", "no isis metric", "no isis hello-interval", "no isis hello-multiplier", "no isis priority", "no isis passive", "no isis password", "no isis csnp-interval", "no isis psnp-interval", "isis hello padding", "isis three-way-handshake");
    expect(runCfg()).toContain("interface Ethernet0\n ip router isis CORE\nexit");
    expect(runCfg()).toContain("router isis CORE\nexit");
  });

  it("rejects what FRR's validation rejects and keeps the old configuration", () => {
    conf("router isis 1", "net 49.0001.0000.0000.0001.00");
    const before = runCfg();
    const desc = (r: string) => r.match(/^% Configuration failed\.\n\nError type: validation\nError description: ([^]*)$/)?.[1];
    expect(desc(conf("router isis 1", "net 49.0001.0000.0000.0001.01"))).toBe("nsel byte (last byte) in area address must be 0");
    expect(desc(conf("router isis 1", "net 49.0002.0000.0000.0002.00"))).toBe("System ID must not change when defining additional area addresses");
    expect(desc(conf("router isis 1", "net 49.1"))).toContain("Unsatisfied pattern");
    expect(desc(conf("interface Ethernet0", "isis metric 5"))).toContain('Mandatory node "area-tag"');
    expect(desc(conf("interface Ethernet0", "ip router isis 1", "ip router isis 2"))).toBe("Changing area tag is not allowed");
    conf("interface Ethernet0", "no ip router isis 1");
    expect(runCfg()).toBe(before);
    conf("interface Ethernet0", "ip router isis 1", "isis metric 100");
    expect(desc(conf("router isis 1", "metric-style narrow"))).toContain("Must condition");
    expect(desc(conf("router isis 1", "redistribute ipv4 static level-2", "is-type level-1"))).toContain("Must condition");
    expect(runCfg()).not.toContain("is-type");
    expect(conf("interface Ethernet0", "isis metric 16777216")).toContain("% Unknown command"); // outside the range of the token
  });

  it("nothing changes in a copy of the network while showing", () => {
    const net = structuredClone(S().network);
    v("show isis neighbor", "show isis database", "show running-config");
    expect(S().network.devices).toEqual(net.devices);
    expect(new Simulation(net)).toBeDefined();
  });
});

describe("around vtysh", () => {
  it("an interactive session keeps its mode on the CLI stack", () => {
    const device = byName("S1");
    const ctx = { device, network: S().network, captures: [], runSim: () => ({ value: undefined as never, events: [] }) };
    let stack = ["vtysh"];
    const prompts: string[] = [];
    for (const l of ["configure terminal", "router isis 1", "net 49.0001.0000.0000.0001.00", "interface Ethernet0", "end", "exit"]) {
      stack = runSonicCli(l, stack, ctx).stack;
      prompts.push(stack.length ? cliPrompt(stack, "s1") : "bash");
    }
    expect(prompts).toEqual(["s1(config)#", "s1(config-router)#", "s1(config-router)#", "s1(config-if)#", "s1#", "bash"]);
  });

  it("KLISH has no IS-IS commands", () => {
    setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
    const id = byName("S1").id;
    S().execCommand(id, "configure terminal");
    expect(out(S().execCommand(id, "router isis 1"))).toContain("Invalid input detected");
    expect(isis()).toBeUndefined();
  });
});
