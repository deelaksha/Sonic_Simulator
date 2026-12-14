/**
 * The tables outside Redis: what the Linux kernel of a switch holds, and what its (simulated)
 * switching chip looks packets up in. Same shape as keyspace(): "TABLE|key" → fields.
 */
import { Device, findInterface } from "../models/device";
import { routeDistance } from "../models/route";
import { vlanMembers } from "../models/vlan-ops";
import { aclEntries } from "./asic-features";

type Rows = Map<string, Record<string, string>>;

const portName = (d: Device, id: string) => findInterface(d, id)?.name ?? id;

export function kernelTables(d: Device): Rows {
  const out: Rows = new Map();
  for (const i of d.interfaces) out.set(`LINK|${i.name}`, { state: i.operState.toUpperCase(), admin: i.adminState, address: i.mac });
  for (const i of d.interfaces) for (const a of [...i.ipv4, ...i.ipv6]) out.set(`ADDRESS|${i.name}|${a.address}/${a.prefix}`, { dev: i.name });
  for (const r of [...d.routingTable, ...d.routingTable6]) out.set(`ROUTE|${r.vrf ? `${r.vrf}|` : ""}${r.destination}/${r.prefix}|${r.nextHop ?? "link"}`, { ...(r.nextHop && { via: r.nextHop }), dev: portName(d, r.interfaceId), proto: r.type === "connected" ? "kernel" : r.type, metric: String(r.metric), distance: String(routeDistance(r)) });
  for (const a of d.arpTable) out.set(`NEIGHBOUR|${a.ip}`, { ...(a.state !== "incomplete" && { lladdr: a.mac }), dev: portName(d, a.interfaceId), state: a.state.toUpperCase() });
  return out;
}

export function chipTables(d: Device): Rows {
  const out: Rows = new Map();
  for (const m of d.macTable) out.set(`L2 MAC|${m.vlan}|${m.mac}`, { port: portName(d, m.interfaceId), type: m.static ? "static" : "dynamic" });
  for (const v of d.config.vlans ?? []) out.set(`VLAN|${v.id}`, { ports: vlanMembers(d, v.id).map((m) => `${m.port}${m.tagged ? " (tagged)" : ""}`).join(", ") || "none" });
  for (const r of [...d.routingTable, ...d.routingTable6]) {
    const hop = r.nextHop && d.arpTable.find((a) => a.ip === r.nextHop && a.state !== "incomplete");
    out.set(`L3 ROUTE|${r.vrf ? `${r.vrf}|` : ""}${r.destination}/${r.prefix}|${r.nextHop ?? "link"}`, {
      action: r.nextHop && !hop ? "to the CPU until the next hop answers ARP" : r.nextHop ? "forward" : "look in L3 HOST",
      port: portName(d, r.interfaceId),
      ...(hop && { "new destination MAC": hop.mac }),
    });
  }
  for (const a of d.arpTable) if (a.state !== "incomplete") out.set(`L3 HOST|${a.ip}`, { port: portName(d, a.interfaceId), "new destination MAC": a.mac });
  for (const e of aclEntries(d)) {
    out.set(`ACL|${e.table}|${e.rule}`, { stage: e.stage, "bound to": e.ports.join(", ") || "nothing: not looked up", priority: String(e.priority), match: Object.entries(e.fields).map(([f, v]) => `${f}=${v}`).join(" "), action: e.action, packets: String(e.packets) });
  }
  return out;
}
