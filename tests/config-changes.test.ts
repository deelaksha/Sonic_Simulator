import { describe, it, expect, beforeEach } from "vitest";
import "../lib/commands/sonic-cli/features";
import { useLabStore } from "../lib/store/lab-store";
import { allMissions } from "../lib/missions";

const S = () => useLabStore.getState();
const dev = (name: string) => Object.values(useLabStore.getState().network.devices).find((d) => d.name === name)!;
const run = (name: string, cmd: string) => useLabStore.getState().execCommand(dev(name).id, cmd);
const changes = () => useLabStore.getState().configChanges;

describe("config change tracking (topology lab)", () => {
  beforeEach(() => {
    useLabStore.getState().newLab();
    useLabStore.getState().loadSample();
  });

  it("records host address changes with previous and new values", () => {
    run("PC1", "ip addr add 10.9.9.9/24 dev eth0");
    const c = changes().at(-1)!;
    expect(c).toMatchObject({ deviceName: "PC1", command: "ip addr add 10.9.9.9/24 dev eth0", kind: "mod", key: "interface eth0", status: "ok" });
    expect(c.prev).toMatch(/^ipv4=\d+\.\d+\.\d+\.\d+\/\d+$/);
    expect(c.next).toContain("10.9.9.9/24");
  });

  it("records SONiC CONFIG_DB additions, modifications and removals as redis keys", () => {
    for (const l of ["configure terminal", "interface Vlan 100", "exit", "interface Ethernet0", "switchport access Vlan 100", "end"]) run("SW1", l);
    expect(changes().some((c) => c.kind === "add" && c.key === "VLAN|Vlan100" && c.next === "vlanid=100" && c.deviceName === "SW1")).toBe(true);
    expect(changes().some((c) => c.kind === "mod" && c.key === "VLAN|Vlan100" && c.prev === "(unset)" && c.next === "members@=Ethernet0")).toBe(true);
    expect(changes().some((c) => c.kind === "add" && c.key === "VLAN_MEMBER|Vlan100|Ethernet0" && c.command === "switchport access Vlan 100")).toBe(true);
    for (const l of ["configure terminal", "interface Ethernet0", "no switchport access Vlan", "end"]) run("SW1", l);
    expect(changes().some((c) => c.kind === "del" && c.key === "VLAN_MEMBER|Vlan100|Ethernet0")).toBe(true);
  });

  it("records a rejected configuration command as failed", () => {
    run("SW1", "sudo config vlan add 100");
    expect(changes().at(-1)).toMatchObject({ kind: "fail", status: "error", deviceName: "SW1" });
  });

  it("records failed configuration commands but ignores show / ping", () => {
    const n = changes().length;
    run("PC1", "ping -c 1 192.168.1.20");
    run("SW1", "show vlan brief");
    expect(changes().length).toBe(n);
    run("PC1", "ip addr add 999.1.1.1/24 dev eth0");
    const c = changes().at(-1)!;
    expect(c).toMatchObject({ kind: "fail", status: "error", deviceName: "PC1" });
  });

  it("is cleared with the lab", () => {
    run("PC1", "ip addr add 10.9.9.9/24 dev eth0");
    expect(changes().length).toBeGreaterThan(0);
    useLabStore.getState().newLab();
    expect(changes()).toHaveLength(0);
  });
});

describe("changes made without the terminal", () => {
  it("an address, gateway, port state and VLAN set in the inspector are listed with the value before", () => {
    S().newLab();
    const [pc, sw] = [S().addDevice("pc"), S().addDevice("switch")];
    S().setInterfaceIp(pc, `${pc}-if0`, "10.0.0.1", 24);
    S().setInterfaceIp(pc, `${pc}-if0`, "10.0.0.2", 24);
    S().setDefaultGateway(pc, "10.0.0.254");
    S().setAdminState(sw, `${sw}-if1`, false);
    S().setAccessVlan(sw, `${sw}-if1`, 20);
    const c = S().configChanges;
    expect(c.find((x) => x.key === "interface eth0" && x.kind === "mod" && /10\.0\.0\.1\//.test(x.prev ?? "") && /10\.0\.0\.2\//.test(x.next ?? ""))).toBeDefined();
    expect(c.find((x) => x.key === "default gateway")).toMatchObject({ kind: "add", next: "via=10.0.0.254" });
    expect(c.find((x) => x.key === "PORT|Ethernet1")).toMatchObject({ kind: "mod", prev: "admin_status=up", next: "admin_status=down" });
    expect(c.some((x) => x.key?.startsWith("VLAN_MEMBER|Vlan20"))).toBe(true);
  });

  it("a PC moved to another subnet loses the gateway of the old one, like on Linux", () => {
    S().newLab();
    const pc = S().addDevice("pc");
    S().setInterfaceIp(pc, `${pc}-if0`, "192.168.1.10", 24);
    S().setDefaultGateway(pc, "192.168.1.1");
    S().setInterfaceIp(pc, `${pc}-if0`, "192.168.1.11", 24);
    expect(S().network.devices[pc].config.defaultGateway).toBe("192.168.1.1");
    S().setInterfaceIp(pc, `${pc}-if0`, "10.0.0.1", 24);
    expect(S().network.devices[pc].config.defaultGateway).toBeUndefined();
    expect(S().network.devices[pc].routingTable.some((r) => r.prefix === 0)).toBe(false);
  });

  it("a lab that was just opened has no changes; a broken one does not give its fault away", () => {
    S().loadFeatureLab("ospf");
    expect(S().configChanges).toEqual([]);
    S().startMission(allMissions().find((m) => m.kind === "troubleshoot")!.id);
    expect(S().configChanges).toEqual([]);
  });
});
