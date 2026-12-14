/**
 * SRv6 rows of every database, and the CONFIG_DB writes that configure it.
 *
 *   CONFIG_DB   SRV6_MY_LOCATORS, SRV6_MY_SIDS (sonic-srv6.yang). There is no `config` command
 *               for them: operators write them with sonic-db-cli / config_db.json.
 *   APPL_DB     SRV6_MY_SID_TABLE "block:node:func:arg:address", ROUTE_TABLE with segment + seg_src,
 *               SRV6_SID_LIST_TABLE under the key of the route (fpmsyncd/routesync.cpp)
 *   ASIC_DB     MY_SID_ENTRY, SRV6_SIDLIST, TUNNEL, NEXT_HOP (orchagent/srv6orch.cpp).
 *               Object types: saitypes.h TUNNEL 42, TUNNEL_TERM 43, SRV6_SIDLIST 61, COUNTER 84
 *   COUNTERS_DB COUNTERS_SRV6_NAME_MAP and the polled counters, while `counterpoll srv6` is on
 */
import { Device } from "../models/device";
import { DEFAULT_VRF } from "../models/vrf";
import { Route } from "../models/route";
import { pollConfig, srv6Stats } from "../protocols/flex-counters";
import { chipEncapSource } from "../protocols/srv6";
import { MySid, mySidKey, mySids, srv6ConfigDbChanged, srv6State } from "../protocols/srv6-config";
import { Row, Tables, put } from "./schema";

const oid = (type: number, n: number) => `oid:0x${type.toString(16)}${n.toString(16).padStart(12, "0")}`;
// Ids above those of asic-db.ts (next hops, router interfaces) and qos-copp-db.ts (counters).
const tunnelOid = (n: number) => oid(0x2a, 0x100 + n);
const OVERLAY_RIF = oid(0x6, 0x10001);
const UNDERLAY_RIF = oid(0x6, 0x10000);
const counterOid = (i: number) => oid(0x54, 0x10000 + i);

const TABLES = { SRV6_MY_LOCATORS: "locators", SRV6_MY_SIDS: "sids" } as const;

export function projectSrv6Config(d: Device, t: Tables): void {
  const { db } = srv6State(d);
  for (const [table, kind] of Object.entries(TABLES)) for (const [key, row] of Object.entries(db[kind])) put(t, table, key, { ...row });
}

/**
 * HSET / HMSET / HDEL / DEL on the two SRv6 tables; undefined = not such a write. The result is
 * the number Redis answers (HMSET: "OK").
 */
export function writeSrv6Config(d: Device, args: string[], now: number): number | "OK" | { wrongArgs: true } | undefined {
  const cmd = args[0]?.toUpperCase();
  if (!["HSET", "HMSET", "HDEL", "DEL"].includes(cmd)) return undefined;
  const keys = cmd === "DEL" ? args.slice(1) : args.slice(1, 2);
  const target = (k: string) => {
    const bar = k.indexOf("|");
    const kind = TABLES[k.slice(0, bar) as keyof typeof TABLES];
    return kind && k.length > bar + 1 ? { kind, key: k.slice(bar + 1) } : undefined;
  };
  if (!keys.length || !keys.every(target)) return undefined;
  const fields = args.slice(2);
  if (cmd !== "DEL" && (!fields.length || (cmd !== "HDEL" && fields.length % 2))) return { wrongArgs: true };
  let n = 0;
  for (const { kind, key } of keys.map((k) => target(k)!)) {
    const old = srv6State(d).db[kind][key];
    if (cmd === "DEL") {
      if (!old) continue;
      n++;
      srv6ConfigDbChanged(d, kind, key, undefined, now);
      continue;
    }
    const row = { ...old };
    if (cmd === "HDEL") {
      for (const f of fields) if (f in row) (n++, delete row[f]);
      if (!n) continue;
    } else for (let i = 0; i < fields.length; i += 2) {
      if (!(fields[i] in row)) n++;
      row[fields[i]] = fields[i + 1];
    }
    srv6ConfigDbChanged(d, kind, key, Object.keys(row).length ? row : undefined, now);
  }
  return cmd === "HMSET" ? "OK" : n;
}

const routeKey = (r: Route, sep: string) => `${(r.vrf ?? DEFAULT_VRF) === DEFAULT_VRF ? "" : r.vrf + sep}${r.destination}/${r.prefix}`;

/** ROUTE_TABLE and SRV6_SID_LIST_TABLE rows of one SRv6 route. */
export function projectSrv6Route(d: Device, t: Tables, r: Route): void {
  const key = routeKey(r, ":");
  put(t, "ROUTE_TABLE", key, { segment: key, seg_src: chipEncapSource(d) ?? "::" });
  put(t, "SRV6_SID_LIST_TABLE", key, { path: r.srv6!.segments[0] }); // dplane_fpm_sonic sends the first segment only
}

export function projectSrv6Appl(d: Device, t: Tables): void {
  for (const s of mySids(d))
    put(t, "SRV6_MY_SID_TABLE", mySidKey(s), { action: s.action, ...(s.vrf ? { vrf: s.vrf } : {}), ...(s.nexthop ? { adj: s.nexthop } : {}) });
}

const isDt = (s: MySid) => s.behavior.startsWith("uDT");
const ACTION: Record<string, string> = { end: "E", "end.x": "X", "end.dt4": "DT4", "end.dt6": "DT6", "end.dt46": "DT46" };

/** `routes`: the selected route(s) of each prefix; `nextHopOf`: the next hop object of a neighbour. */
export function projectSrv6Asic(d: Device, t: Tables, routes: Route[][], vr: (vrf: string) => string, switchOid: string, nextHopOf: (iface: string, ip: string) => string | undefined): void {
  const A = (type: string, key: string, row: Row) => put(t, "ASIC_STATE", `SAI_OBJECT_TYPE_${type}:${key}`, row);
  const sids = mySids(d).filter((s) => !s.pending);
  const srv6 = routes.filter((g) => g[0].srv6).map((g) => g[0]);
  const src = chipEncapSource(d);
  if (!sids.length && !srv6.length) return;
  const loopback = { SAI_ROUTER_INTERFACE_ATTR_TYPE: "SAI_ROUTER_INTERFACE_TYPE_LOOPBACK", SAI_ROUTER_INTERFACE_ATTR_VIRTUAL_ROUTER_ID: vr(DEFAULT_VRF) };
  A("ROUTER_INTERFACE", UNDERLAY_RIF, loopback);

  // Decapsulation: one IP-in-IP tunnel per DSCP mode, terminated per SID.
  const modes = (["uniform", "pipe"] as const).filter((m) => sids.some((s) => s.dscp === m));
  if (modes.length) A("ROUTER_INTERFACE", OVERLAY_RIF, { ...loopback, SAI_ROUTER_INTERFACE_ATTR_MTU: "9100" });
  for (const m of modes)
    A("TUNNEL", tunnelOid(modes.indexOf(m) + 1), {
      SAI_TUNNEL_ATTR_TYPE: "SAI_TUNNEL_TYPE_IPINIP",
      SAI_TUNNEL_ATTR_OVERLAY_INTERFACE: OVERLAY_RIF,
      SAI_TUNNEL_ATTR_UNDERLAY_INTERFACE: UNDERLAY_RIF,
      SAI_TUNNEL_ATTR_PEER_MODE: "SAI_TUNNEL_PEER_MODE_P2MP",
      SAI_TUNNEL_ATTR_DECAP_DSCP_MODE: `SAI_TUNNEL_DSCP_MODE_${m.toUpperCase()}_MODEL`,
      SAI_TUNNEL_ATTR_DECAP_TTL_MODE: "SAI_TUNNEL_TTL_MODE_PIPE_MODEL",
    });
  sids.forEach((s, i) => {
    const tunnel = s.dscp && tunnelOid(modes.indexOf(s.dscp) + 1);
    if (tunnel)
      A("TUNNEL_TERM_TABLE_ENTRY", oid(0x2b, 0x100 + i), {
        SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_VR_ID: vr(DEFAULT_VRF),
        SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_TYPE: "SAI_TUNNEL_TERM_TABLE_ENTRY_TYPE_P2MP",
        SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_TUNNEL_TYPE: "SAI_TUNNEL_TYPE_IPINIP",
        SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_ACTION_TUNNEL_ID: tunnel,
        SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_DST_IP: s.addr,
      });
    const counted = pollConfig(d, "srv6").enabled;
    if (counted) A("COUNTER", counterOid(i), { SAI_COUNTER_ATTR_TYPE: "SAI_COUNTER_TYPE_REGULAR" });
    const flavor = tunnel ? "USD" : isDt(s) ? undefined : "PSP_AND_USD";
    const key = { args_len: "0", function_len: String(s.func), locator_block_len: String(s.block), locator_node_len: String(s.node), sid: s.addr, switch_id: switchOid, vr_id: vr(DEFAULT_VRF) };
    A("MY_SID_ENTRY", JSON.stringify(key), {
      SAI_MY_SID_ENTRY_ATTR_ENDPOINT_BEHAVIOR: `SAI_MY_SID_ENTRY_ENDPOINT_BEHAVIOR_${ACTION[s.action] ?? s.action.toUpperCase()}`,
      ...(flavor ? { SAI_MY_SID_ENTRY_ATTR_ENDPOINT_BEHAVIOR_FLAVOR: `SAI_MY_SID_ENTRY_ENDPOINT_BEHAVIOR_FLAVOR_${flavor}` } : {}),
      ...(isDt(s) ? { SAI_MY_SID_ENTRY_ATTR_VRF: vr(s.vrf ?? DEFAULT_VRF) } : {}),
      ...(s.nexthop ? { SAI_MY_SID_ENTRY_ATTR_NEXT_HOP_ID: nextHopOf(s.iface!, s.nexthop) ?? "oid:0x0" } : {}),
      ...(tunnel ? { SAI_MY_SID_ENTRY_ATTR_TUNNEL_ID: tunnel } : {}),
      ...(counted ? { SAI_MY_SID_ENTRY_ATTR_COUNTER_ID: counterOid(i) } : {}),
    });
  });

  // Encapsulation: one SRv6 tunnel (its source address), a SID list and a next hop per first SID.
  if (!srv6.length || !src) return;
  const tunnel = tunnelOid(0);
  A("TUNNEL", tunnel, { SAI_TUNNEL_ATTR_TYPE: "SAI_TUNNEL_TYPE_SRV6", SAI_TUNNEL_ATTR_UNDERLAY_INTERFACE: UNDERLAY_RIF, SAI_TUNNEL_ATTR_ENCAP_SRC_IP: src });
  const lists = [...new Set(srv6.map((r) => r.srv6!.segments[0]))];
  lists.forEach((sid, i) => {
    A("SRV6_SIDLIST", oid(0x3d, i + 1), { SAI_SRV6_SIDLIST_ATTR_SEGMENT_LIST: `1:${sid}`, SAI_SRV6_SIDLIST_ATTR_TYPE: "SAI_SRV6_SIDLIST_TYPE_ENCAPS_RED" });
    A("NEXT_HOP", oid(0x4, 0x10000 + i), { SAI_NEXT_HOP_ATTR_TYPE: "SAI_NEXT_HOP_TYPE_SRV6_SIDLIST", SAI_NEXT_HOP_ATTR_SRV6_SIDLIST_ID: oid(0x3d, i + 1), SAI_NEXT_HOP_ATTR_TUNNEL_ID: tunnel });
  });
  for (const r of srv6)
    A("ROUTE_ENTRY", JSON.stringify({ dest: `${r.destination}/${r.prefix}`, switch_id: switchOid, vr: vr(r.vrf ?? DEFAULT_VRF) }), {
      SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION: "SAI_PACKET_ACTION_FORWARD",
      SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID: oid(0x4, 0x10000 + lists.indexOf(r.srv6!.segments[0])),
    });
}

/** The polled counters of the SIDs in the chip: the name map and one COUNTERS row each. */
export function projectSrv6Counters(chip: Device, t: Tables, now = Date.now()): void {
  if (!pollConfig(chip, "srv6").enabled) return;
  const stats = srv6Stats(chip, now);
  const map: Row = {};
  mySids(chip).filter((s) => !s.pending).forEach((s, i) => {
    map[s.prefix] = counterOid(i);
    const c = stats[s.prefix];
    put(t, "COUNTERS", counterOid(i), { SAI_COUNTER_STAT_PACKETS: String(c?.packets ?? 0), SAI_COUNTER_STAT_BYTES: String(c?.bytes ?? 0) });
  });
  if (Object.keys(map).length) put(t, "COUNTERS_SRV6_NAME_MAP", "", map);
}
