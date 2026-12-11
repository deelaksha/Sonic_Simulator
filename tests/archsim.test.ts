import { describe, it, expect } from "vitest";
import { ArchSim } from "../lib/archsim/engine";
import { SCENARIOS } from "../lib/archsim/scenarios";
import { FAULTS } from "../lib/archsim/faults";
import { ROUTER_MAC, asicKey, vlanOid } from "../lib/archsim/state";
import type { FaultId } from "../lib/archsim/types";

const run = (sim: ArchSim, ...lines: string[]) => lines.map((l) => sim.cli(l));

const A = { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", srcIp: "192.168.10.10" };
const B = { inPort: "Ethernet4", srcMac: "00:00:00:00:00:0b", srcIp: "192.168.10.20" };

function l2(sim: ArchSim) {
  run(sim, "configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport access Vlan 10", "exit", "interface Ethernet8", "switchport access Vlan 10", "end");
}
function l3(sim: ArchSim) {
  run(sim, "configure terminal", "vlan 10", "exit", "vlan 20", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet8", "switchport access Vlan 20", "exit", "interface Vlan 10", "ip address 192.168.10.1/24", "exit", "interface Vlan 20", "ip address 192.168.20.1/24", "end");
}

describe("archsim: boot", () => {
  it("boots into a consistent state", () => {
    const sim = new ArchSim();
    expect(Object.keys(sim.st.dbs.HW_PORT)).toHaveLength(32);
    expect(sim.st.dbs.HW_PORT.Ethernet0.oper).toBe("up");
    expect(sim.st.dbs.HW_PORT.Ethernet64.oper).toBe("down");
    expect(sim.st.dbs.APPL_DB["PORT_TABLE:Ethernet0"].oper_status).toBe("up");
    expect(sim.st.dbs.HW_TRAP.lldp.action).toBe("trap");
    expect(sim.st.dbs.HW_TRAP.arp_request.action).toBe("copy");
    expect(sim.log).toHaveLength(0); // silent boot
  });
  it("the boot scenario records the sequence step by step", () => {
    const sim = new ArchSim();
    const steps = sim.scenario("boot");
    expect(steps.length).toBeGreaterThan(15);
    expect(steps[0].nodes).toContain("psu1");
    expect(steps.some((s) => s.nodes.includes("pcie") && s.nodes.includes("asic"))).toBe(true);
  });
});

describe("archsim: CLI → DBs → hardware stay in sync", () => {
  it("vlan create / delete propagates through every layer", () => {
    const sim = new ArchSim();
    const r = run(sim, "configure terminal", "vlan 100");
    expect(r[1].error).toBe(false);
    expect(sim.st.dbs.CONFIG_DB["VLAN|Vlan100"].vlanid).toBe("100");
    expect(sim.st.dbs.APPL_DB["VLAN_TABLE:Vlan100"]).toBeDefined();
    expect(sim.st.dbs.ASIC_DB[asicKey("VLAN", vlanOid(100))].SAI_VLAN_ATTR_VLAN_ID).toBe("100");
    expect(sim.st.dbs.HW_VLAN["100"]).toBeDefined();
    expect(sim.st.dbs.STATE_DB["VLAN_TABLE|Vlan100"].state).toBe("ok");
    expect(sim.st.dbs.KERNEL["link|Vlan100"]).toBeDefined();
    const nodes = r[1].steps.flatMap((s) => s.nodes);
    for (const n of ["klish", "restconf", "translib", "xfmr", "cvl", "config_db", "vlanmgrd", "appl_db", "orchagent", "asic_db", "syncd", "sai", "sdk", "pcie", "asic", "state_db"]) expect(nodes).toContain(n);
    run(sim, "exit", "no vlan 100");
    expect(sim.st.dbs.CONFIG_DB["VLAN|Vlan100"]).toBeUndefined();
    expect(sim.st.dbs.ASIC_DB[asicKey("VLAN", vlanOid(100))]).toBeUndefined();
    expect(sim.st.dbs.HW_VLAN["100"]).toBeUndefined();
  });

  it("access and trunk membership program PVID and tagging", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal", "vlan 10", "exit", "vlan 20", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport trunk allowed Vlan 10,20", "end");
    expect(sim.st.dbs.HW_VLAN["10|Ethernet0"].mode).toBe("untagged");
    expect(sim.st.dbs.HW_PORT.Ethernet0.pvid).toBe("10");
    expect(sim.st.dbs.HW_VLAN["10|Ethernet4"].mode).toBe("tagged");
    expect(sim.st.dbs.HW_VLAN["20|Ethernet4"].mode).toBe("tagged");
    expect(sim.cli("show running-configuration").output).toContain(" switchport trunk allowed Vlan 10,20");
  });

  it("each step carries diffs and an isolated snapshot", () => {
    const sim = new ArchSim();
    const steps = run(sim, "configure terminal", "vlan 100")[1].steps;
    const cfgStep = steps.find((s) => s.diffs.some((d) => d.db === "CONFIG_DB" && d.key === "VLAN|Vlan100"))!;
    expect(cfgStep).toBeDefined();
    expect(cfgStep.snapshot!.dbs.HW_VLAN["100"]).toBeUndefined(); // hardware not yet programmed at that point
    expect(steps[steps.length - 1].snapshot!.dbs.HW_VLAN["100"]).toBeDefined();
  });
});

describe("archsim: negative CLI cases", () => {
  it("rejects bad input at the right layer", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal");
    const parse = sim.cli("vlan 4095");
    expect(parse.error).toBe(true);
    expect(parse.output.join("\n")).toContain("Invalid input");
    expect(parse.steps.map((s) => s.nodes).flat()).toEqual(["klish"]);

    run(sim, "vlan 10", "exit", "interface Ethernet0");
    const cvl = sim.cli("switchport access Vlan 30");
    expect(cvl.error).toBe(true);
    expect(cvl.output[0]).toMatch(/Vlan30 is not configured/);
    expect(sim.st.dbs.CONFIG_DB["VLAN_MEMBER|Vlan30|Ethernet0"]).toBeUndefined();

    run(sim, "switchport access Vlan 10");
    expect(sim.cli("ip address 10.1.1.1/24").output[0]).toMatch(/switchport/);
    run(sim, "exit");
    expect(sim.cli("no vlan 10").output[0]).toMatch(/has member ports/);
    expect(sim.cli("interface Ethernet3").output[0]).toMatch(/does not exist/);
    expect(sim.cli("frobnicate").error).toBe(true);
    expect(sim.cli("interface Ethernet4").error).toBe(false);
    expect(sim.cli("channel-group 5").output[0]).toMatch(/PortChannel5 does not exist/);
    expect(sim.cli("sflow sampling-rate 10").error).toBe(true);
  });
});

describe("archsim: data plane", () => {
  it("unknown unicast floods, learning makes it known", () => {
    const sim = new ArchSim();
    l2(sim);
    expect(sim.packet({ ...A, dstMac: "00:00:00:00:00:0b" }).result.decision).toBe("flooded");
    expect(sim.packet({ ...B, dstMac: "00:00:00:00:00:0a" }).result.egress).toEqual(["Ethernet0"]);
    const k = sim.packet({ ...A, dstMac: "00:00:00:00:00:0b" }).result;
    expect(k.decision).toBe("forwarded");
    expect(k.egress).toEqual(["Ethernet4"]);
    expect(sim.cli("show mac address-table").output.join("\n")).toMatch(/00:00:00:00:00:0b\s+dynamic\s+Ethernet4/);
    expect(sim.st.dbs.STATE_DB["FDB_TABLE|Vlan10:00:00:00:00:00:0a"].port).toBe("Ethernet0");
  });

  it("tags toward trunks, strips toward access ports, filters foreign VLANs", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport trunk allowed Vlan 10", "end");
    const s1 = sim.packet({ ...B, tagged: true, vlan: 10, dstMac: "00:00:00:00:00:0a" }).steps;
    expect(s1.find((s) => s.title.startsWith("Egress E"))!.detail).toMatch(/tag stripped/);
    const s2 = sim.packet({ ...A, dstMac: "00:00:00:00:00:0b" }).steps;
    expect(s2.find((s) => s.title.startsWith("Egress E"))!.detail).toMatch(/tag VID 10 added/);
    expect(sim.packet({ ...A, tagged: true, vlan: 20 }).result.dropReason).toMatch(/VLAN 20/);
  });

  it("routes between SVIs, follows static routes, traps TTL 1, drops on LPM miss", () => {
    const sim = new ArchSim();
    l3(sim);
    const glean = sim.packet({ ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20" }).result;
    expect(glean.decision).toBe("trapped");
    expect(sim.st.dbs.KERNEL["neigh|192.168.20.20"].state).toBe("INCOMPLETE");
    sim.packet({ inPort: "Ethernet8", srcMac: "00:00:00:00:20:20", srcIp: "192.168.20.20", dstIp: "192.168.20.1", dstMac: ROUTER_MAC, protocol: "arp-reply" });
    expect(sim.st.dbs.APPL_DB["NEIGH_TABLE:Vlan20:192.168.20.20"].neigh).toBe("00:00:00:00:20:20");
    expect(sim.st.dbs.HW_NEIGH["192.168.20.20"].mac).toBe("00:00:00:00:20:20");
    expect(sim.packet({ ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20" }).result.egress).toEqual(["Ethernet8"]);
    run(sim, "configure terminal", "ip route 10.1.0.0/16 192.168.20.20", "end");
    expect(sim.st.dbs.HW_ROUTE["10.1.0.0/16"]).toBeDefined();
    expect(sim.packet({ ...A, dstMac: ROUTER_MAC, dstIp: "10.1.2.3" }).result.egress).toEqual(["Ethernet8"]);
    expect(sim.packet({ ...A, dstMac: ROUTER_MAC, dstIp: "172.31.0.1" }).result.dropReason).toMatch(/LPM miss/);
    expect(sim.packet({ ...A, dstMac: ROUTER_MAC, dstIp: "10.1.2.3", ttl: 1 }).result.cpu).toMatch(/Time Exceeded/);
  });

  it("parks a static route until its next hop resolves", () => {
    const sim = new ArchSim();
    l3(sim);
    run(sim, "configure terminal", "ip route 10.9.0.0/16 192.168.20.30", "end");
    expect(sim.st.dbs.HW_ROUTE["10.9.0.0/16"]).toBeUndefined();
    expect(sim.cli("show ip route").output.join("\n")).toMatch(/S>q 10\.9\.0\.0\/16/);
    sim.packet({ inPort: "Ethernet8", srcMac: "00:00:00:00:20:30", srcIp: "192.168.20.30", dstIp: "192.168.20.1", dstMac: ROUTER_MAC, protocol: "arp-reply" });
    expect(sim.st.dbs.HW_ROUTE["10.9.0.0/16"]).toBeDefined();
  });
});

describe("archsim: scenarios", () => {
  for (const vendor of ["broadcom", "marvell"] as const)
    for (const sc of SCENARIOS)
      it(`[${vendor}] ${sc.n}. ${sc.title}`, () => {
        const sim = new ArchSim(vendor);
        const steps = sim.scenario(sc.id);
        expect(steps.length).toBeGreaterThan(5);
        for (const s of steps) {
          expect(s.nodes.length).toBeGreaterThan(0);
          expect(s.snapshot).toBeDefined();
        }
      });

  it("scenario outcomes", () => {
    const sim = new ArchSim();
    sim.scenario("lldp");
    expect(sim.st.dbs.APPL_DB["LLDP_ENTRY_TABLE:Ethernet0"].lldp_rem_chassis_id).toBe("00:1c:73:aa:bb:01");
    sim.scenario("bgp-ospf");
    expect(sim.st.dbs.HW_ROUTE["172.16.0.0/16"]).toBeDefined();
    expect(sim.st.dbs.DAEMON["bgp|neighbor|10.0.0.2"].state).toBe("Established");
    expect(sim.st.dbs.DAEMON["ospf|neighbor|10.0.0.2"].state).toBe("Init");
    expect(sim.st.counters.ports.Ethernet12.txPkts).toBeGreaterThan(0);
    sim.scenario("acl");
    expect(sim.st.counters.acl["BLOCK-TELNET|RULE_10"]).toBe(1);
    expect(sim.st.counters.acl["BLOCK-TELNET|RULE_20"]).toBe(1);
    sim.scenario("qos");
    expect(sim.st.counters.queues["Ethernet8|0"].drops).toBe(5000);
    expect(sim.st.counters.queues["Ethernet8|5"].drops).toBe(0);
    sim.scenario("sflow");
    expect(sim.st.counters.sflowSamples).toBe(4);
    expect(sim.st.counters.sflowDatagrams).toBe(1);
    sim.scenario("vxlan");
    expect(sim.st.dbs.HW_FDB["10|00:00:00:00:00:bb"].port).toBe("VTEP:2.2.2.2");
    expect(sim.st.counters.ports.Ethernet12.txPkts).toBe(1);
    sim.scenario("mclag");
    expect(sim.st.dbs.HW_FDB["10|00:00:00:00:00:cc"].port).toBe("Ethernet120");
    expect(sim.st.dbs.STATE_DB["MCLAG_TABLE|1"].oper_status).toBe("up");
    expect(sim.st.counters.ports.Ethernet120.txPkts).toBeGreaterThan(0);
    sim.scenario("cpu-trap");
    expect(sim.cli("tcpdump -i Ethernet0").output.join("\n")).toMatch(/LLDP/);
  });
});

describe("archsim: fault injection", () => {
  const withFault = (f: FaultId) => {
    const sim = new ArchSim();
    sim.faults.add(f);
    return sim;
  };
  it("every fault has a root cause and debug commands", () => {
    for (const f of FAULTS) {
      expect(f.rootCause.length).toBeGreaterThan(40);
      expect(f.debug.length).toBeGreaterThan(1);
    }
  });
  it("cli_validation stops at CVL", () => {
    const sim = withFault("cli_validation");
    const r = run(sim, "configure terminal", "vlan 100")[1];
    expect(r.error).toBe(true);
    expect(r.steps.find((s) => s.fault === "cli_validation")!.nodes).toContain("cvl");
    expect(sim.st.dbs.CONFIG_DB["VLAN|Vlan100"]).toBeUndefined();
  });
  it("bad_transformer writes the wrong value", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal", "vlan 10", "exit", "interface Ethernet0");
    sim.faults.add("bad_transformer");
    sim.cli("switchport access Vlan 10");
    expect(sim.st.dbs.CONFIG_DB["VLAN_MEMBER|Vlan10|Ethernet0"].tagging_mode).toBe("tagged");
  });
  it("missing_configdb looks successful but nothing lands", () => {
    const sim = withFault("missing_configdb");
    const r = run(sim, "configure terminal", "vlan 100")[1];
    expect(r.error).toBe(false);
    expect(sim.st.dbs.CONFIG_DB["VLAN|Vlan100"]).toBeUndefined();
  });
  it("swss_failure stops before ASIC_DB", () => {
    const sim = withFault("swss_failure");
    run(sim, "configure terminal", "vlan 100");
    expect(sim.st.dbs.APPL_DB["VLAN_TABLE:Vlan100"]).toBeDefined();
    expect(sim.st.dbs.ASIC_DB[asicKey("VLAN", vlanOid(100))]).toBeUndefined();
  });
  it("db_mismatch makes ASIC_DB and hardware disagree with CONFIG_DB", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal", "vlan 10", "exit", "interface Ethernet0");
    sim.faults.add("db_mismatch");
    sim.cli("switchport access Vlan 10");
    expect(sim.st.dbs.CONFIG_DB["VLAN_MEMBER|Vlan10|Ethernet0"].tagging_mode).toBe("untagged");
    expect(sim.st.dbs.HW_VLAN["10|Ethernet0"].mode).toBe("tagged");
  });
  it("sai_failure leaves hardware unprogrammed", () => {
    const sim = withFault("sai_failure");
    run(sim, "configure terminal", "vlan 100");
    expect(sim.st.dbs.ASIC_DB[asicKey("VLAN", vlanOid(100))]).toBeDefined();
    expect(sim.st.dbs.HW_VLAN["100"]).toBeUndefined();
  });
  it("vlan_member_mismatch drops traffic despite consistent DBs", () => {
    const sim = new ArchSim();
    run(sim, "configure terminal", "vlan 10", "exit");
    sim.faults.add("vlan_member_mismatch");
    run(sim, "interface Ethernet0", "switchport access Vlan 10", "end");
    expect(sim.st.dbs.STATE_DB["VLAN_MEMBER_TABLE|Vlan10|Ethernet0"]).toBeDefined();
    expect(sim.st.dbs.HW_VLAN["10|Ethernet0"]).toBeUndefined();
    expect(sim.packet({ ...A }).result.decision).toBe("dropped");
  });
  it("incorrect_fdb learns on the wrong port", () => {
    const sim = new ArchSim();
    l2(sim);
    sim.faults.add("incorrect_fdb");
    sim.packet({ ...A });
    expect(sim.st.dbs.HW_FDB["10|00:00:00:00:00:0a"].port).not.toBe("Ethernet0");
  });
  it("cpu_trap_failure drops LLDP", () => {
    const sim = withFault("cpu_trap_failure");
    const r = sim.packet({ inPort: "Ethernet0", protocol: "lldp", srcMac: "00:1c:73:aa:bb:01" }).result;
    expect(r.decision).toBe("dropped");
    expect(sim.st.dbs.APPL_DB["LLDP_ENTRY_TABLE:Ethernet0"]).toBeUndefined();
  });
  it("sflow_failure produces no samples", () => {
    const sim = new ArchSim();
    l2(sim);
    run(sim, "configure terminal", "sflow collector 10.10.10.100", "interface Ethernet0", "sflow sampling-rate 256", "exit", "sflow enable", "end");
    sim.faults.add("sflow_failure");
    sim.packet({ ...A, count: 1024 });
    expect(sim.st.counters.sflowSamples).toBe(0);
  });
});
