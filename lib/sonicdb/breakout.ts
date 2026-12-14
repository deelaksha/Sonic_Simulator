/**
 * Dynamic port breakout: ConfigMgmtDPB.breakOutPort (sonic-config-engine /
 * sonic-utilities config_mgmt.py). The ports of the old mode are deleted and those
 * of the new one added. Configuration that names an old port is a dependency: it is
 * refused, or deleted first when forced.
 *
 * The dependencies are the CONFIG_DB rows that name the port, so a feature needs no
 * code here. A cable stays on the first lane group, as a plain cable does; a cable on
 * a lane group that the new mode has no port for is taken out.
 */
import { Device } from "../models/device";
import { NetInterface, createInterface } from "../models/interface";
import { NetworkState, connectionFor, refreshLink, unlinkConnection } from "../models/topology";
import { featureState } from "../models/feature-state";
import { rebuildConnectedRoutes, rebuildConnectedRoutes6 } from "../models/factory";
import { BREAKOUT_KEY, BreakoutStore, Cage, childPorts } from "../models/port-breakout";
import { PRESERVED_KEYS } from "./persist";
import { projectConfigDb } from "./config-db";

/** The port itself or one of its sub-interfaces ("Ethernet0.10"). */
const names = (v: unknown, ports: string[]): boolean =>
  typeof v === "string" && v.split(",").some((s) => ports.some((p) => s === p || s.startsWith(`${p}.`)));

/** CONFIG_DB rows that name one of the ports, "TABLE|key". */
export function breakoutDeps(d: Device, ports: string[]): string[] {
  const out: string[] = [];
  for (const [table, rows] of Object.entries(projectConfigDb(d))) {
    if (table === "PORT" || table === "BREAKOUT_CFG") continue;
    for (const [key, row] of Object.entries(rows)) {
      const used = key.split("|").some((k) => names(k, ports)) || Object.values(row).some((v) => (Array.isArray(v) ? v.some((x) => names(x, ports)) : names(v, ports)));
      if (used) out.push(key ? `${table}|${key}` : table);
    }
  }
  return out;
}

/** Fields that identify the port a list entry is about; in any other field the port is only a setting of the entry. */
const ID_FIELDS = new Set(["name", "port", "iface", "ifname", "ifName", "if_name", "interface", "ctx"]);

/** Delete every entry about the ports from a feature store. */
function forget(node: unknown, ports: string[]): void {
  if (Array.isArray(node)) {
    for (let k = node.length - 1; k >= 0; k--) {
      const e = node[k];
      const about = e && typeof e === "object" && Object.entries(e).some(([f, v]) => ID_FIELDS.has(f) && names(v, ports));
      if (names(e, ports) || about) node.splice(k, 1);
      else forget(e, ports);
    }
  } else if (node && typeof node === "object") {
    const o = node as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (k.split("|").some((x) => names(x, ports))) delete o[k];
      else if (names(v, ports)) {
        const left = (v as string).split(",").filter((s) => !names(s, ports)).join(",");
        if (left) o[k] = left;
        else delete o[k];
      } else forget(v, ports);
    }
  }
}

export type BreakoutResult = { deps: string[] } | { uncabled: string[] };

/** Break out a cage. Returns the dependencies when there are any and `force` is not set; nothing has changed then. */
export function breakOut(d: Device, net: NetworkState, cage: Cage, mode: string, force: boolean): BreakoutResult {
  const old = cage.ports.map((p) => p.name);
  const deps = breakoutDeps(d, old);
  if (deps.length && !force) return { deps };

  const gone = new Set(d.interfaces.filter((i) => names(i.name, old)).map((i) => i.id));
  const parent = cage.ports[0];
  const kept = new Set<string>();
  const children = childPorts(cage, mode).map((c): NetInterface => {
    // Identity by lane: the first port keeps the id (and the cable) and the MAC of the cage.
    const id = c.offset ? `${parent.id}-lane${c.offset}` : parent.id;
    const mac = c.offset ? parent.mac.replace(/^((?:..:){2})../, `$1${c.offset.toString(16).padStart(2, "0").toUpperCase()}`) : parent.mac;
    kept.add(id);
    const was = d.interfaces.find((i) => i.id === id);
    return { ...createInterface(id, c.name, mac), speed: c.speed, adminState: "down", subport: c.subport, connectedTo: was?.connectedTo };
  });

  const uncabled: string[] = [];
  for (const p of cage.ports) {
    const cable = connectionFor(net, d.id, p.id);
    if (!cable || kept.has(p.id)) continue;
    const far = cable.a.deviceId === d.id && cable.a.interfaceId === p.id ? cable.b : cable.a;
    const fd = net.devices[far.deviceId];
    uncabled.push(`${p.name} - ${fd?.name} ${fd?.interfaces.find((i) => i.id === far.interfaceId)?.name}`);
    unlinkConnection(net, cable.id);
  }

  const at = d.interfaces.indexOf(parent);
  const rest = (from: number, to?: number) => d.interfaces.slice(from, to).filter((i) => !gone.has(i.id));
  d.interfaces = [...rest(0, at), ...children, ...rest(at)];
  d.arpTable = d.arpTable.filter((e) => !gone.has(e.interfaceId));
  d.ndpTable = d.ndpTable.filter((e) => !gone.has(e.interfaceId));
  d.macTable = d.macTable.filter((e) => !gone.has(e.interfaceId));
  for (const [k, v] of Object.entries(d.config.features ?? {})) if (k !== BREAKOUT_KEY && !PRESERVED_KEYS.has(k)) forget(v, old);

  const st = featureState<BreakoutStore>(d, BREAKOUT_KEY, () => ({}));
  if (mode === cage.modes[0]) delete st[cage.parent];
  else st[cage.parent] = { mode, speed: cage.speed, lanes: cage.lanes };

  for (const c of children) refreshLink(net, d.id, c.id);
  rebuildConnectedRoutes(d);
  rebuildConnectedRoutes6(d);
  return { uncabled };
}
