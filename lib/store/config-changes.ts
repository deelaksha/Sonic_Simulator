/**
 * Configuration change tracking for the topology lab: a command's effect is the
 * diff between a device's configuration projected before and after it ran.
 * SONiC devices are projected through the existing CONFIG_DB projection
 * (lib/sonicdb) so the changes read exactly like redis keys; hosts are projected
 * from their Linux-side config (hostname, addresses, admin state, static routes).
 * Pure functions — the store calls them around execCommand / runCliScript.
 */
import type { Device } from "../models/device";
import type { OutputLine } from "../commands/types";
import { projectConfigDb, isSonicDevice } from "../sonicdb/config-db";
import { flatten } from "../sonicdb/schema";
import type { DbChange } from "../sonicdb/explain";
import { effectsOf, Via, viaOf } from "../sonicdb/flow";

export interface ConfigChange {
  id: number;
  ts: number;
  deviceId: string;
  deviceName: string;
  command: string;
  /** added / modified / removed configuration, or a configuration command that failed */
  kind: "add" | "mod" | "del" | "fail";
  /** Where it is kept: "CONFIG_DB" on a SONiC device, "Linux" on a host. */
  db?: string;
  /** config object, e.g. "VLAN_MEMBER|Vlan10|Ethernet0" or "eth0 ipv4" */
  key?: string;
  prev?: string;
  next?: string;
  status: "ok" | "error";
  message?: string;
  /** On the first change of a command: how it was given, and what it did in every database (lib/sonicdb/flow.ts). */
  via?: Via;
  effects?: DbChange[];
}

type Proj = Map<string, Record<string, string>>;

export const configHome = (d: Device) => (isSonicDevice(d) ? "CONFIG_DB" : "Linux");

export function projectConfig(d: Device): Proj {
  if (isSonicDevice(d)) return flatten(projectConfigDb(d), "|");
  const p: Proj = new Map();
  p.set("hostname", { hostname: d.config.hostname });
  if (d.config.defaultGateway) p.set("default gateway", { via: d.config.defaultGateway });
  if (d.config.defaultGateway6) p.set("default gateway (IPv6)", { via: d.config.defaultGateway6 });
  for (const i of d.interfaces) {
    const row: Record<string, string> = { admin: i.adminState };
    if (i.ipv4.length) row.ipv4 = i.ipv4.map((a) => `${a.address}/${a.prefix}`).join(", ");
    const v6 = i.ipv6.filter((a) => !a.address.toLowerCase().startsWith("fe80"));
    if (v6.length) row.ipv6 = v6.map((a) => `${a.address}/${a.prefix}`).join(", ");
    p.set(`interface ${i.name}`, row);
  }
  for (const r of d.routingTable)
    if (r.type === "static") p.set(`route ${r.destination}/${r.prefix}`, { via: r.nextHop ?? "on-link", dev: d.interfaces.find((i) => i.id === r.interfaceId)?.name ?? "?" });
  return p;
}

const fmt = (r?: Record<string, string>) =>
  r
    ? Object.entries(r)
        .filter(([k]) => k !== "NULL")
        .map(([k, v]) => `${k}=${v}`)
        .join("  ") || "(exists)"
    : undefined;

/** Fields that differ, shown only for those fields (prev → next). */
function changedFields(a: Record<string, string>, b: Record<string, string>): [Record<string, string>, Record<string, string>] {
  const pa: Record<string, string> = {};
  const pb: Record<string, string> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (a[k] !== b[k]) {
      if (a[k] !== undefined) pa[k] = a[k];
      if (b[k] !== undefined) pb[k] = b[k];
    }
  return [pa, pb];
}

/** Configuration-looking commands, so a failed one is still reported. */
const CONFIG_CMD = /^(sudo\s+)?(config\b|ip\s+(-[46]\s+)?(a|addr|address|r|route|link)\s+(add|del|delete|set|change|replace|flush)\b|ifconfig\s+\S+\s+\S|route\s+(add|del)\b|hostname\s+\S|nmcli\b)/;

export function diffConfig(
  before: Proj,
  after: Proj,
  base: { deviceId: string; deviceName: string; command: string; ts: number; inConfigMode: boolean; output: OutputLine[]; db?: string },
  nextId: () => number,
): ConfigChange[] {
  const errors = base.output.filter((o) => o.kind === "error").map((o) => o.text.trim());
  const status: ConfigChange["status"] = errors.length ? "error" : "ok";
  const out: ConfigChange[] = [];
  const mk = (c: Omit<ConfigChange, "id" | "ts" | "deviceId" | "deviceName" | "command" | "status">): ConfigChange => ({
    id: nextId(),
    ts: base.ts,
    deviceId: base.deviceId,
    deviceName: base.deviceName,
    command: base.command,
    db: base.db,
    status,
    message: errors[0],
    ...c,
  });
  for (const [k, a] of after) {
    const b = before.get(k);
    if (!b) out.push(mk({ kind: "add", key: k, next: fmt(a) }));
    else {
      const [pb, pa] = changedFields(b, a);
      const side = (r: Record<string, string>) => (Object.keys(r).length ? fmt(r) : "(unset)");
      if (Object.keys(pb).length || Object.keys(pa).length) out.push(mk({ kind: "mod", key: k, prev: side(pb), next: side(pa) }));
    }
  }
  for (const [k, b] of before) if (!after.has(k)) out.push(mk({ kind: "del", key: k, prev: fmt(b) }));
  const cmd = base.command.trim();
  if (!out.length && errors.length && (base.inConfigMode || CONFIG_CMD.test(cmd)) && !/^(do\s+)?show\b/.test(cmd))
    out.push(mk({ kind: "fail" }));
  return out;
}

const EFFECTS_KEPT = 40;
export const CONFIG_CHANGE_LIMIT = 500;

/** Add the changes of one command to the list. What it did in the databases is kept for the latest commands only. */
export function appendChanges(list: ConfigChange[], fresh: ConfigChange[], before?: Device, after?: Device, klish = false): ConfigChange[] {
  if (!fresh.length) return list;
  if (before && after && isSonicDevice(after) && fresh[0].kind !== "fail") {
    const effects = effectsOf(before, after);
    fresh = [{ ...fresh[0], via: viaOf(fresh[0].command, klish), effects }, ...fresh.slice(1)];
  }
  const all = [...list, ...fresh].slice(-CONFIG_CHANGE_LIMIT);
  let left = all.filter((c) => c.effects).length - EFFECTS_KEPT;
  return left > 0 ? all.map((c) => (c.effects && left-- > 0 ? { ...c, effects: undefined } : c)) : all;
}
