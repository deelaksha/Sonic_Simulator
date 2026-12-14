/** What a change did in every database, and which entries a packet used. */
import type { SimEvent } from "../engine/events";
import { Device } from "../models/device";
import { keyspace } from "./project";
import { DbName } from "./schema";
import { chipTables, kernelTables } from "./tables";

/** Redis databases, and the two places outside Redis that hold forwarding state. */
export type Place = DbName | "Linux kernel" | "Switching chip";
export const placeRows = (d: Device, p: Place) => (p === "Linux kernel" ? kernelTables(d) : p === "Switching chip" ? chipTables(d) : keyspace(d, p));

export interface DbChange {
  db: Place;
  key: string;
  op: "added" | "modified" | "removed";
  fields: { field: string; before?: string; after?: string }[];
}

/** CONFIG_DB → APPL_DB → ASIC_DB / STATE_DB differences between two moments of one switch. */
export function propagation(before: Device, after: Device): DbChange[] {
  const out: DbChange[] = [];
  for (const db of ["CONFIG_DB", "APPL_DB", "ASIC_DB", "STATE_DB"] as DbName[]) {
    const [a, b] = [keyspace(before, db), keyspace(after, db)];
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const [x, y] = [a.get(key), b.get(key)];
      const fields = [...new Set([...Object.keys(x ?? {}), ...Object.keys(y ?? {})])].filter((f) => x?.[f] !== y?.[f]).map((field) => ({ field, before: x?.[field], after: y?.[field] }));
      if (x && y && !fields.length) continue;
      out.push({ db, key, op: !x ? "added" : !y ? "removed" : "modified", fields });
    }
  }
  return out;
}

export interface Used {
  title: string;
  where: { name: string; entry?: string }[];
}

/** The table entries the switch's lookups matched in these events, in every place that holds them. */
export function entriesUsed(d: Device, events: readonly SimEvent[]): Used[] {
  const keys = { APPL_DB: [...keyspace(d, "APPL_DB").keys()], STATE_DB: [...keyspace(d, "STATE_DB").keys()], ASIC_DB: [...keyspace(d, "ASIC_DB").keys()] };
  const find = (db: keyof typeof keys, prefix: string, needle: string) => keys[db].find((k) => k.startsWith(prefix) && k.toLowerCase().includes(needle.toLowerCase()));
  const sai = (type: string, needle: string) => ({ name: "ASIC_DB (SAI object, programmed into the chip)", entry: find("ASIC_DB", `ASIC_STATE:SAI_OBJECT_TYPE_${type}`, needle) });
  /** What the packet was really matched against. */
  const chip = (table: string, entry: string) => ({ name: `Switching chip, ${table} table (looked up for this packet)`, entry });
  const out = new Map<string, Used>();
  const add = (title: string, ...where: Used["where"]) => out.set(title, { title, where });
  for (const e of events) {
    if (e.deviceId !== d.id || !e.detail) continue;
    const t = e.detail;
    if (t.kind === "route-lookup") {
      const r = t.routingTable.find((x) => x.matched);
      if (!r) continue;
      const prefix = `${r.destination}/${r.prefix}`;
      add(
        `Route ${prefix} for ${t.destinationIp}`,
        { name: "Linux kernel routing table", entry: `${prefix}${r.nextHop ? ` via ${r.nextHop}` : ""} dev ${r.iface}` },
        { name: "APPL_DB", entry: find("APPL_DB", "ROUTE_TABLE:", prefix) },
        sai("ROUTE_ENTRY", prefix),
        chip("L3 ROUTE", `${prefix} → ${r.nextHop ? `next hop ${r.nextHop}, ` : ""}${r.iface}`),
      );
    } else if (t.kind === "arp-lookup" && t.result === "resolved") {
      add(
        `Neighbour ${t.targetIp}`,
        { name: "Linux kernel neighbour table", entry: `${t.targetIp} lladdr ${t.resolvedMac}` },
        { name: "APPL_DB", entry: keys.APPL_DB.find((k) => k.startsWith("NEIGH_TABLE:") && k.endsWith(`:${t.targetIp}`)) },
        sai("NEIGHBOR_ENTRY", `"${t.targetIp}"`),
        chip("L3 HOST", `${t.targetIp} → ${t.resolvedMac}`),
      );
    } else if (t.kind === "mac-lookup" && t.result === "found") {
      // The chip learns MACs itself and reports them up, so there is no APPL_DB row for a learned one.
      add(
        `MAC ${t.destinationMac} in VLAN ${t.vlan} → ${t.outputInterfaces.join(", ")}`,
        chip("L2 MAC", `VLAN ${t.vlan}, ${t.destinationMac} → ${t.outputInterfaces.join(", ")}`),
        sai("FDB_ENTRY", t.destinationMac),
        { name: "STATE_DB (learned by the chip, reported to software)", entry: find("STATE_DB", `FDB_TABLE|Vlan${t.vlan}:`, t.destinationMac) },
      );
    }
  }
  return [...out.values()];
}
