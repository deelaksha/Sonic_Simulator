/**
 * The parts inside a device, for the hardware view: what each part does, and what this device
 * holds there now. Only facts of the simulation are listed; sizes and models of parts are not simulated.
 */
import { Device, isSwitch } from "../models/device";
import { keyspace } from "../sonicdb/project";
import { savedFile } from "../sonicdb/persist";
import { configDbJson } from "../sonicdb/project";
import { chipTables, kernelTables } from "../sonicdb/tables";
import { cpuView, frontPorts, hostView, speedLabel } from "./model";

export type PartId = "fwd" | "mac" | "phy" | "cpu" | "ram" | "ssd" | "mgmt";
export interface Part {
  title: string;
  about: string;
  facts: [string, string][];
  /** Ports of the part: name, then values under `head`. */
  table?: { head: string[]; rows: { port?: string; cells: (string | number)[] }[] };
}

const countBy = (keys: Iterable<string>) => {
  const n = new Map<string, number>();
  for (const k of keys) n.set(k.split("|")[0], (n.get(k.split("|")[0]) ?? 0) + 1);
  return n;
};
const tables = (rows: Map<string, unknown>): [string, string][] => [...countBy(rows.keys())].map(([t, n]) => [t, `${n} ${n === 1 ? "entry" : "entries"}`]);
const onChip = (d: Device) => (d.config.features?.["dataplane-mode"] as { mode?: string } | undefined)?.mode === "hardware";

export function boardPart(d: Device, id: PartId): Part {
  const sw = isSwitch(d.type);
  const ports = frontPorts(d);
  switch (id) {
    case "fwd":
      if (!sw) return { title: "Forwarding", about: "Every packet is handled by software on the CPU.", facts: tables(kernelTables(d)) };
      return {
        title: "Switching chip (ASIC)",
        about: onChip(d) ? "Forwards packets between ports by itself, with the tables below. syncd fills them through SAI from ASIC_DB." : "This switch runs as SONiC-VS: the Linux kernel forwards, and the tables below are what a chip would hold.",
        facts: tables(chipTables(d)),
      };
    case "mac":
      return {
        title: sw ? "MACs, inside the switching chip" : "MAC, inside the network card",
        about: "Finds the start and end of each frame, checks its FCS and counts it.",
        facts: [],
        table: { head: ["port", "MAC address", "frames in", "frames out", "bytes in", "bytes out", "dropped"], rows: ports.map((p) => ({ port: p.id, cells: [p.name, p.mac, p.statistics.rxFrames, p.statistics.txFrames, p.statistics.rxBytes, p.statistics.txBytes, p.statistics.rxDropped + p.statistics.txDropped] })) },
      };
    case "phy":
      return {
        title: "PHYs",
        about: "Turn bits into a signal on the cable and back, and find out whether there is a link. Many chips have them built in; others use separate parts next to the ports. Signal quality is not simulated.",
        facts: [],
        table: { head: ["port", "link", "speed", "duplex", "set to"], rows: ports.map((p) => ({ port: p.id, cells: [p.name, p.operState, speedLabel(p.speed), p.duplex, p.adminState] })) },
      };
    case "cpu": {
      if (!sw) {
        const h = hostView(d);
        return { title: "CPU", about: "Runs the operating system: ARP, IP, TCP and UDP, and the programs.", facts: [["Addresses", h.addresses.join(", ") || "none"], ["Gateway", h.gateway ?? "none"], ["Open sockets", String(h.sockets.length)]] };
      }
      const c = cpuView(d);
      return {
        title: "CPU",
        about: "Runs Linux and the SONiC containers. It gets packets for the switch itself, protocol packets and exceptions; each kind has a trap and a rate limit (CoPP).",
        facts: [
          ["Received", `${c.totalTrapped} packets`],
          ["Rate limited", `${c.totalPoliced} packets dropped`],
          ["Containers", c.containers.filter((x) => x.state.startsWith("enabled") || x.state === "always_enabled").map((x) => x.name).join(", ")],
        ],
        table: { head: ["trap group", "CPU queue", "packets", "dropped"], rows: c.groups.map((g) => ({ cells: [g.group, g.queue, g.pkts, g.dropPkts] })) },
      };
    }
    case "ram":
      return {
        title: "Memory (RAM)",
        about: sw ? "Holds the Redis databases and the tables of the Linux kernel. All of it is gone after a reboot, and is built again from the saved configuration." : "Holds the tables of the operating system. They are gone after a reboot.",
        facts: [...(sw ? (["CONFIG_DB", "APPL_DB", "ASIC_DB", "STATE_DB", "COUNTERS_DB"] as const).map((db): [string, string] => [db, `${keyspace(d, db).size} keys`]) : []), ...tables(kernelTables(d)).map(([t, n]): [string, string] => [`Kernel ${t.toLowerCase()}`, n])],
      };
    case "ssd": {
      const saved = savedFile(d);
      return {
        title: "Storage (SSD)",
        about: "Keeps the SONiC image and /etc/sonic/config_db.json. Only what is saved there comes back after a reboot.",
        facts: [
          ["Saved", saved ? new Date(saved.savedAtMs).toLocaleString() : "not yet. `config save -y` or `write memory` does it"],
          ["In use now", !saved ? "" : saved.json === configDbJson(d) ? "the same as the saved configuration" : "differs from the saved configuration"],
        ],
      };
    }
    case "mgmt": {
      const m = d.interfaces.find((i) => i.management);
      return {
        title: "Management port",
        about: "Goes to the CPU with its own cable. It never takes part in the switching between the front ports.",
        facts: m ? [["Port", `${m.name}, ${m.operState}`], ["Address", m.ipv4.map((a) => `${a.address}/${a.prefix}`).join(", ") || "none"], ["MAC", m.mac], ["Frames", `${m.statistics.rxFrames} in, ${m.statistics.txFrames} out`]] : [],
      };
    }
  }
}
