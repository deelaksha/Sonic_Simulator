import { describe, it, expect, beforeEach } from "vitest";
import { useLabStore } from "../lib/store/lab-store";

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
