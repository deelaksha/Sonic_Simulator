import { describe, expect, it } from "vitest";
import "../lib/commands/sonic-cli/features";
import { useLabStore } from "../lib/store/lab-store";
import { chipTables, kernelTables } from "../lib/sonicdb/tables";
import { entriesUsed } from "../lib/sonicdb/explain";
import { cpuSees } from "../lib/commands/tcpdump";

const S = () => useLabStore.getState();
const dev = (name: string) => Object.values(S().network.devices).find((d) => d.name === name)!;

describe("tables outside Redis", () => {
  it("the chip knows the MACs and VLANs it forwards with, the kernel its links, addresses and neighbours", () => {
    S().newLab();
    S().loadSample();
    expect([...chipTables(dev("SW1")).keys()].some((k) => k.startsWith("L2 MAC|"))).toBe(false); // nothing learned before any traffic
    S().execCommand(dev("PC1").id, "ping -c 1 192.168.100.101");
    const mac = dev("PC2").interfaces[0].mac;
    expect(chipTables(dev("SW1")).get(`L2 MAC|1|${mac}`)).toEqual({ port: "Ethernet1", type: "dynamic" });
    expect(kernelTables(dev("PC1")).get("NEIGHBOUR|192.168.100.101")).toMatchObject({ lladdr: mac, dev: "eth0" });
    // the entry a packet used is named in the chip, next to its copies in the databases
    const used = entriesUsed(dev("SW1"), S().events).find((u) => u.title.includes(mac))!;
    expect(used.where[0]).toMatchObject({ name: expect.stringContaining("L2 MAC"), entry: expect.stringContaining("Ethernet1") });
  });

  it("with a forwarding chip, the CPU does not see a ping between two hosts, and does see one to the switch", () => {
    S().newLab();
    S().loadSample();
    S().setDataplaneMode(dev("SW1").id, "hardware");
    S().execCommand(dev("PC1").id, "ping -c 1 192.168.100.101");
    const icmp = () => S().captures.filter((c) => c.deviceId === dev("SW1").id && c.frame.icmp);
    expect(icmp().length).toBe(4);
    expect(icmp().filter((c) => cpuSees(c, dev("SW1")))).toEqual([]);
    const before = icmp().length;
    S().execCommand(dev("PC1").id, "ping -c 1 192.168.100.1");
    const own = icmp().slice(before);
    expect(own.map((c) => c.dir)).toEqual(["rx", "tx"]); // request and reply
    expect(own.every((c) => cpuSees(c, dev("SW1")))).toBe(true);
  });
});
