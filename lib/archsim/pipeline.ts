/**
 * The SONiC control-path engine: CONFIG_DB change → manager daemon → APPL_DB →
 * orchagent → ASIC_DB → syncd → SAI → vendor SDK → (PCIe) → ASIC hardware tables,
 * plus the reverse/side paths (FDB learn notifications, kernel neighbours →
 * neighsyncd, FRR routes → fpmsyncd, LAG / MC-LAG failover).
 *
 * The hardware tables are programmed ONLY from ASIC_DB-shaped SAI writes
 * (applyHw), exactly like syncd programs silicon from ASIC_DB — so any divergence
 * injected upstream shows up downstream.
 */
import { CABLED, PORT_NAMES } from "./catalog";
import { FaultId, Row } from "./types";
import type { SdkOp, VendorProfile } from "./vendors";
import {
  CPU_PORT_OID,
  OT,
  Recorder,
  SWITCH_OID,
  SimState,
  VR_OID,
  asicKey,
  bridgePortName,
  bridgePortOid,
  delRow,
  getRow,
  inPrefix,
  ip4,
  isLag,
  isV6,
  keysOf,
  networkOf,
  oid,
  oidNum,
  portIndex,
  portNameFromOid,
  portOid,
  rifName,
  rifOid,
  setRow,
  vlanOid,
} from "./state";

export interface Ctx {
  st: SimState;
  v: VendorProfile;
  faults: Set<FaultId>;
  rec: Recorder;
}

export interface Change {
  op: "set" | "del";
  table: string;
  key: string;
  fields?: Row;
}

export interface AsicWrite {
  op: "create" | "set" | "remove";
  type: string;
  id: string;
  attrs: Row;
  sdk: SdkOp;
}

const strHash = (s: string) => {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) & 0xffffff;
  return h;
};
export const aclTableOid = (name: string) => oid(OT.ACL_TABLE, strHash(name));
export const aclEntryOid = (table: string, rule: string) => oid(OT.ACL_ENTRY, strHash(`${table}|${rule}`));
export const nhOid = (ip: string) => oid(OT.NEXT_HOP, isV6(ip) ? strHash(ip) : (ip4(ip) ?? 0) >>> 0);
export const vlanMemberOid = (vid: number, member: string) => oid(OT.VLAN_MEMBER, vid * 0x100000 + oidNum(bridgePortOid(member)));
const samplerOid = (rate: number) => oid(OT.SAMPLEPACKET, rate);
const tunnelOid = (name: string) => oid(OT.TUNNEL, strHash(name));
const json = (o: Record<string, string>) =>
  JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
export const routeKey = (dest: string) => json({ dest, switch_id: SWITCH_OID, vr: VR_OID });
export const neighKey = (ip: string, rif: string) => json({ ip, rif: rifOid(rif), switch_id: SWITCH_OID });
export const fdbKey = (vid: number, mac: string) => json({ bvid: vlanOid(vid), mac: mac.toUpperCase(), switch_id: SWITCH_OID });

/* ======================================================= hardware application */

const SAI_API: Record<string, string> = {
  SWITCH: "switch",
  PORT: "port",
  LAG: "lag",
  LAG_MEMBER: "lag",
  VLAN: "vlan",
  VLAN_MEMBER: "vlan",
  BRIDGE_PORT: "bridge",
  ROUTER_INTERFACE: "router_interface",
  ROUTE_ENTRY: "route",
  NEXT_HOP: "next_hop",
  NEIGHBOR_ENTRY: "neighbor",
  FDB_ENTRY: "fdb",
  ACL_TABLE: "acl",
  ACL_ENTRY: "acl",
  ACL_COUNTER: "acl",
  SAMPLEPACKET: "samplepacket",
  HOSTIF: "hostif",
  HOSTIF_TRAP: "hostif",
  HOSTIF_TRAP_GROUP: "hostif",
  TUNNEL: "tunnel",
  TUNNEL_TERM_TABLE_ENTRY: "tunnel",
  TUNNEL_MAP_ENTRY: "tunnel",
  ISOLATION_GROUP: "isolation_group",
  ISOLATION_GROUP_MEMBER: "isolation_group",
  MIRROR_SESSION: "mirror",
};

export function saiCall(w: AsicWrite): string {
  const obj = w.type.toLowerCase();
  const fn = w.op === "set" ? `set_${obj}_attribute` : `${w.op}_${obj}`;
  const attrs = Object.entries(w.attrs)
    .map(([k, val]) => `${k.replace(/^SAI_\w+?_ATTR_/, "")}=${val}`)
    .join(", ");
  return `sai_${SAI_API[w.type] ?? obj}_api->${fn}(${attrs})`;
}

const trapQueue = (groupOid: string) => String(oidNum(groupOid));

function recomputeLag(st: SimState, lag: string) {
  const row = getRow(st, "HW_LAG", lag);
  if (!row) return;
  const up = keysOf(st, "HW_LAG", `${lag}|`).some((k) => {
    const m = k.split("|")[1];
    return getRow(st, "HW_LAG", k)?.egress === "enabled" && getRow(st, "HW_PORT", m)?.oper === "up";
  });
  setRow(st, "HW_LAG", lag, { oper: up ? "up" : "down" });
}

/** syncd/SDK side: apply one SAI write to the simulated silicon tables. */
export function applyHw(st: SimState, w: AsicWrite): void {
  const a = w.attrs;
  const rm = w.op === "remove";
  switch (w.type) {
    case "PORT": {
      const name = portNameFromOid(w.id);
      if (w.op === "create") {
        setRow(st, "HW_PORT", name, { admin: "down", oper: "down", speed: a.SAI_PORT_ATTR_SPEED ?? "100000", lanes: a.SAI_PORT_ATTR_HW_LANE_LIST ?? "", pvid: "1" });
        return;
      }
      const f: Row = {};
      if (a.SAI_PORT_ATTR_ADMIN_STATE) {
        f.admin = a.SAI_PORT_ATTR_ADMIN_STATE === "true" ? "up" : "down";
        f.oper = f.admin === "up" && CABLED.has(name) ? "up" : "down";
      }
      if (a.SAI_PORT_ATTR_SPEED) f.speed = a.SAI_PORT_ATTR_SPEED;
      if (a.SAI_PORT_ATTR_PORT_VLAN_ID) f.pvid = a.SAI_PORT_ATTR_PORT_VLAN_ID;
      if (a.SAI_PORT_ATTR_INGRESS_SAMPLEPACKET_ENABLE) f.sampler = a.SAI_PORT_ATTR_INGRESS_SAMPLEPACKET_ENABLE;
      if (a.SAI_PORT_ATTR_INGRESS_ACL) f.acl_in = a.SAI_PORT_ATTR_INGRESS_ACL;
      setRow(st, "HW_PORT", name, f);
      if (f.oper) for (const k of keysOf(st, "HW_LAG")) if (k.endsWith(`|${name}`)) recomputeLag(st, k.split("|")[0]);
      return;
    }
    case "LAG": {
      const name = portNameFromOid(w.id);
      if (rm) return delRow(st, "HW_LAG", name);
      if (w.op === "create") setRow(st, "HW_LAG", name, { oper: "down", pvid: "1" });
      else {
        const f: Row = {};
        if (a.SAI_LAG_ATTR_PORT_VLAN_ID) f.pvid = a.SAI_LAG_ATTR_PORT_VLAN_ID;
        if (a.SAI_LAG_ATTR_INGRESS_ACL) f.acl_in = a.SAI_LAG_ATTR_INGRESS_ACL;
        setRow(st, "HW_LAG", name, f);
      }
      return;
    }
    case "LAG_MEMBER": {
      const lag = a.SAI_LAG_MEMBER_ATTR_LAG_ID ? portNameFromOid(a.SAI_LAG_MEMBER_ATTR_LAG_ID) : w.id.split("#")[0];
      const port = a.SAI_LAG_MEMBER_ATTR_PORT_ID ? portNameFromOid(a.SAI_LAG_MEMBER_ATTR_PORT_ID) : w.id.split("#")[1];
      if (rm) delRow(st, "HW_LAG", `${lag}|${port}`);
      else if (w.op === "create") setRow(st, "HW_LAG", `${lag}|${port}`, { egress: "enabled" });
      else setRow(st, "HW_LAG", `${lag}|${port}`, { egress: a.SAI_LAG_MEMBER_ATTR_EGRESS_DISABLE === "true" ? "disabled" : "enabled" });
      recomputeLag(st, lag);
      return;
    }
    case "VLAN": {
      const vid = rm ? oidNum(w.id) : Number(a.SAI_VLAN_ATTR_VLAN_ID);
      if (rm) {
        delRow(st, "HW_VLAN", String(vid));
        return;
      }
      setRow(st, "HW_VLAN", String(vid), { vid: String(vid), learning: "enabled" });
      return;
    }
    case "VLAN_MEMBER": {
      const n = oidNum(w.id);
      const vid = rm ? Math.floor(n / 0x100000) : oidNum(a.SAI_VLAN_MEMBER_ATTR_VLAN_ID);
      const member = rm ? bridgePortName(oid(OT.BRIDGE_PORT, n % 0x100000)) : bridgePortName(a.SAI_VLAN_MEMBER_ATTR_BRIDGE_PORT_ID);
      if (rm) return delRow(st, "HW_VLAN", `${vid}|${member}`);
      setRow(st, "HW_VLAN", `${vid}|${member}`, { mode: a.SAI_VLAN_MEMBER_ATTR_VLAN_TAGGING_MODE === "SAI_VLAN_TAGGING_MODE_TAGGED" ? "tagged" : "untagged" });
      return;
    }
    case "ROUTER_INTERFACE": {
      const name = rifName(w.id);
      if (rm) return delRow(st, "HW_RIF", name);
      const vlan = a.SAI_ROUTER_INTERFACE_ATTR_TYPE === "SAI_ROUTER_INTERFACE_TYPE_VLAN";
      setRow(st, "HW_RIF", name, {
        type: vlan ? "vlan" : "port",
        ...(vlan ? { vid: String(oidNum(a.SAI_ROUTER_INTERFACE_ATTR_VLAN_ID)) } : { port: portNameFromOid(a.SAI_ROUTER_INTERFACE_ATTR_PORT_ID) }),
        mac: a.SAI_ROUTER_INTERFACE_ATTR_SRC_MAC_ADDRESS,
      });
      return;
    }
    case "NEXT_HOP": {
      if (rm) return delRow(st, "HW_NEIGH", `nh|${w.id}`);
      setRow(st, "HW_NEIGH", `nh|${w.id}`, { ip: a.SAI_NEXT_HOP_ATTR_IP, rif: rifName(a.SAI_NEXT_HOP_ATTR_ROUTER_INTERFACE_ID) });
      return;
    }
    case "NEIGHBOR_ENTRY": {
      const k = JSON.parse(w.id) as { ip: string; rif: string };
      if (rm) return delRow(st, "HW_NEIGH", k.ip);
      setRow(st, "HW_NEIGH", k.ip, { mac: a.SAI_NEIGHBOR_ENTRY_ATTR_DST_MAC_ADDRESS.toLowerCase(), rif: rifName(k.rif) });
      return;
    }
    case "ROUTE_ENTRY": {
      const { dest } = JSON.parse(w.id) as { dest: string };
      if (rm) return delRow(st, "HW_ROUTE", dest);
      const nh = a.SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID;
      const via = nh === CPU_PORT_OID ? "CPU" : nh.startsWith(`oid:0x${OT.ROUTER_INTERFACE.toString(16)}0`) ? `rif:${rifName(nh)}` : `nh:${nh}`;
      const nexthop = via.startsWith("nh:") ? getRow(st, "HW_NEIGH", `nh|${nh}`)?.ip ?? "?" : via === "CPU" ? "ip2me" : "connected";
      setRow(st, "HW_ROUTE", dest, { action: (a.SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION ?? "SAI_PACKET_ACTION_FORWARD").replace("SAI_PACKET_ACTION_", ""), via, nexthop });
      return;
    }
    case "FDB_ENTRY": {
      const k = JSON.parse(w.id) as { bvid: string; mac: string };
      const key = `${oidNum(k.bvid)}|${k.mac.toLowerCase()}`;
      if (rm) return delRow(st, "HW_FDB", key);
      const port = a.SAI_FDB_ENTRY_ATTR_ENDPOINT_IP ? `VTEP:${a.SAI_FDB_ENTRY_ATTR_ENDPOINT_IP}` : bridgePortName(a.SAI_FDB_ENTRY_ATTR_BRIDGE_PORT_ID);
      setRow(st, "HW_FDB", key, { port, type: a.SAI_FDB_ENTRY_ATTR_TYPE === "SAI_FDB_ENTRY_TYPE_STATIC" ? "static" : "dynamic" });
      return;
    }
    case "ACL_TABLE": {
      if (rm) return delRow(st, "HW_ACL", w.id);
      setRow(st, "HW_ACL", w.id, { kind: "table", stage: "ingress", name: a.NAME ?? "" });
      return;
    }
    case "ACL_ENTRY": {
      if (rm) return delRow(st, "HW_ACL", w.id);
      const strip = (s?: string) => (s ? s.split("&")[0] : "any");
      // "10.0.0.0&mask:255.0.0.0" → "10.0.0.0/8"
      const cidr = (s?: string) => {
        if (!s) return "any";
        const [ip, mask] = s.split("&mask:");
        const bits = mask.split(".").reduce((n, o) => n + (Number(o) >>> 0).toString(2).replace(/0/g, "").length, 0);
        return `${ip}/${bits}`;
      };
      setRow(st, "HW_ACL", w.id, {
        kind: "entry",
        table: a.SAI_ACL_ENTRY_ATTR_TABLE_ID,
        rule: a.NAME ?? "",
        prio: a.SAI_ACL_ENTRY_ATTR_PRIORITY,
        src: cidr(a.SAI_ACL_ENTRY_ATTR_FIELD_SRC_IP),
        dst: cidr(a.SAI_ACL_ENTRY_ATTR_FIELD_DST_IP),
        proto: strip(a.SAI_ACL_ENTRY_ATTR_FIELD_IP_PROTOCOL),
        l4dst: strip(a.SAI_ACL_ENTRY_ATTR_FIELD_L4_DST_PORT),
        action: (a.SAI_ACL_ENTRY_ATTR_ACTION_PACKET_ACTION ?? "").replace("SAI_PACKET_ACTION_", ""),
        hits: "0",
      });
      return;
    }
    case "SAMPLEPACKET": {
      if (rm) return delRow(st, "HW_SAMPLER", w.id);
      setRow(st, "HW_SAMPLER", w.id, { rate: a.SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE, type: "slow-path (to CPU)" });
      return;
    }
    case "HOSTIF_TRAP": {
      const t = (a.SAI_HOSTIF_TRAP_ATTR_TRAP_TYPE ?? w.id).replace("SAI_HOSTIF_TRAP_TYPE_", "").toLowerCase();
      if (rm) return delRow(st, "HW_TRAP", t);
      setRow(st, "HW_TRAP", t, {
        action: (a.SAI_HOSTIF_TRAP_ATTR_PACKET_ACTION ?? "").replace("SAI_PACKET_ACTION_", "").toLowerCase(),
        queue: trapQueue(a.SAI_HOSTIF_TRAP_ATTR_TRAP_GROUP),
      });
      return;
    }
    case "TUNNEL": {
      if (rm) return delRow(st, "HW_TUNNEL", "vtep");
      setRow(st, "HW_TUNNEL", "vtep", { src: a.SAI_TUNNEL_ATTR_ENCAP_SRC_IP, type: "VXLAN" });
      return;
    }
    case "TUNNEL_TERM_TABLE_ENTRY": {
      const ip = a.SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_DST_IP ?? w.id.split("#")[1];
      if (rm) return delRow(st, "HW_TUNNEL", `term|${ip}`);
      setRow(st, "HW_TUNNEL", `term|${ip}`, { decap: "VXLAN UDP 4789" });
      return;
    }
    case "TUNNEL_MAP_ENTRY": {
      const vni = a.SAI_TUNNEL_MAP_ENTRY_ATTR_VNI_ID_KEY ?? w.id.split("#")[1];
      const vid = a.SAI_TUNNEL_MAP_ENTRY_ATTR_VLAN_ID_VALUE ?? w.id.split("#")[2];
      if (rm) {
        delRow(st, "HW_TUNNEL", `vni|${vni}`);
        delRow(st, "HW_TUNNEL", `vlan|${vid}`);
        return;
      }
      setRow(st, "HW_TUNNEL", `vni|${vni}`, { vlan: vid });
      setRow(st, "HW_TUNNEL", `vlan|${vid}`, { vni });
      return;
    }
    case "MIRROR_SESSION": {
      const name = a.NAME ?? w.id;
      if (rm) return delRow(st, "HW_MIRROR", name);
      setRow(st, "HW_MIRROR", name, { type: "SPAN (local)", src: a.SRC, dst: portNameFromOid(a.SAI_MIRROR_SESSION_ATTR_MONITOR_PORT), direction: a.DIRECTION });
      return;
    }
    case "ISOLATION_GROUP_MEMBER": {
      const member = bridgePortName(a.SAI_ISOLATION_GROUP_MEMBER_ATTR_ISOLATION_OBJECT);
      setRow(st, "HW_LAG", member, rm ? { isolated_from: "" } : { isolated_from: a.PEER_LINK ?? "" });
      return;
    }
    default:
      return; // SWITCH, BRIDGE_PORT, HOSTIF, ACL_COUNTER, ISOLATION_GROUP: no table effect modelled
  }
}

/** db_mismatch: orchagent emits a wrong attribute value. */
function corrupt(w: AsicWrite): AsicWrite {
  const a = { ...w.attrs };
  const flip = (k: string, x: string, y: string) => (a[k] = a[k] === x ? y : x);
  if (a.SAI_VLAN_MEMBER_ATTR_VLAN_TAGGING_MODE) flip("SAI_VLAN_MEMBER_ATTR_VLAN_TAGGING_MODE", "SAI_VLAN_TAGGING_MODE_TAGGED", "SAI_VLAN_TAGGING_MODE_UNTAGGED");
  else if (a.SAI_VLAN_ATTR_VLAN_ID) a.SAI_VLAN_ATTR_VLAN_ID = String(Number(a.SAI_VLAN_ATTR_VLAN_ID) + 1);
  else if (a.SAI_PORT_ATTR_PORT_VLAN_ID) a.SAI_PORT_ATTR_PORT_VLAN_ID = String(Number(a.SAI_PORT_ATTR_PORT_VLAN_ID) + 1);
  else if (a.SAI_PORT_ATTR_ADMIN_STATE) flip("SAI_PORT_ATTR_ADMIN_STATE", "true", "false");
  else if (a.SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION) a.SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION = "SAI_PACKET_ACTION_DROP";
  else if (a.SAI_NEIGHBOR_ENTRY_ATTR_DST_MAC_ADDRESS) a.SAI_NEIGHBOR_ENTRY_ATTR_DST_MAC_ADDRESS = a.SAI_NEIGHBOR_ENTRY_ATTR_DST_MAC_ADDRESS.slice(0, -2) + "FF";
  else if (a.SAI_ACL_ENTRY_ATTR_ACTION_PACKET_ACTION) flip("SAI_ACL_ENTRY_ATTR_ACTION_PACKET_ACTION", "SAI_PACKET_ACTION_DROP", "SAI_PACKET_ACTION_FORWARD");
  else if (a.SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE) a.SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE = String(Number(a.SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE) * 1000);
  return { ...w, attrs: a };
}

/* ==================================================== generic orchagent tail */

/** orchagent → ASIC_DB → syncd → SAI → SDK → PCIe → ASIC. Returns false where the flow stops. */
export function asicProgram(ctx: Ctx, from: string, orch: string, writes: AsicWrite[], why: string): boolean {
  const { rec, st, v, faults } = ctx;
  if (!writes.length) return true;
  if (faults.has("swss_failure")) {
    rec.step({
      kind: "error",
      fault: "swss_failure",
      title: `${orch}: failed to process ${why}`,
      detail: "orchagent popped the task but its doTask() failed; the entry stays in m_toSync and is retried forever. Nothing reaches ASIC_DB, so the hardware is never programmed.",
      nodes: [from, "orchagent"],
      code: `ERR swss#orchagent: :- doTask: Failed to process ${why}, retrying`,
    });
    return false;
  }
  rec.step({ kind: "control", title: `${orch} processes ${why}`, detail: "orchagent consumes the entry, resolves dependencies and builds SAI objects (sairedis).", nodes: [from, "orchagent"] });

  const mismatch = faults.has("db_mismatch");
  const final = writes.map((w) => (mismatch && w.op !== "remove" ? corrupt(w) : w));
  rec.step(
    {
      kind: mismatch ? "error" : "db",
      fault: mismatch ? "db_mismatch" : undefined,
      title: `orchagent writes ${final.length} SAI object${final.length > 1 ? "s" : ""} to ASIC_DB`,
      detail: mismatch
        ? "INJECTED: orchagent translated the entry into the WRONG SAI attribute values. ASIC_DB (and the hardware programmed from it) now disagree with CONFIG_DB."
        : "sairedis serialises each SAI call into ASIC_DB (ASIC_STATE:SAI_OBJECT_TYPE_*) and syncd is notified.",
      nodes: ["orchagent", "asic_db"],
      code: final.map((w) => `${w.op === "remove" ? "DEL" : "HSET"} ${asicKey(w.type, w.id)}`).join("\n"),
    },
    () => {
      for (const w of final) {
        const k = asicKey(w.type, w.id);
        // NAME / PEER_LINK are simulator bookkeeping for the hardware view, not SAI attributes
        const attrs = Object.fromEntries(Object.entries(w.attrs).filter(([a]) => a.startsWith("SAI_")));
        if (w.op === "remove") delRow(st, "ASIC_DB", k);
        else setRow(st, "ASIC_DB", k, Object.keys(attrs).length ? attrs : { NULL: "NULL" }, w.op === "create");
      }
    },
  );

  if (faults.has("sai_failure")) {
    rec.step({
      kind: "error",
      fault: "sai_failure",
      title: "syncd: SAI call returned SAI_STATUS_FAILURE",
      detail: "The vendor SAI rejected the request (e.g. table full / unsupported attribute). ASIC_DB has the object but the hardware does not. In real SONiC orchagent usually aborts here (handleSaiCreateStatus).",
      nodes: ["asic_db", "syncd", "sai"],
      code: `${saiCall(final[0])}\n  → SAI_STATUS_FAILURE (-1)`,
    });
    return false;
  }
  rec.step({
    kind: "control",
    title: `syncd → SAI (${v.saiLib})`,
    detail: "syncd translates virtual OIDs to real hardware IDs and calls the vendor SAI.",
    nodes: ["asic_db", "syncd", "sai"],
    code: final.map(saiCall).join("\n"),
  });

  const memberBug = faults.has("vlan_member_mismatch") && final.some((w) => w.type === "VLAN_MEMBER" && w.op === "create");
  rec.step(
    {
      kind: memberBug ? "error" : "control",
      fault: memberBug ? "vlan_member_mismatch" : undefined,
      title: memberBug ? "SDK reports success but VLAN membership NOT written to hardware" : `${v.id === "broadcom" ? "Broadcom SDK" : "Marvell CPSS"} programs ASIC tables over PCIe`,
      detail: memberBug
        ? "INJECTED: the SDK returned OK but the ASIC's VLAN membership bitmap was not updated. All DBs agree with each other — only a hardware dump shows the gap."
        : "The SDK writes the ASIC's internal tables/registers through the kernel driver and PCIe BAR.",
      nodes: ["sai", "sdk", "drivers", "pcie", "asic"],
      code: [...new Set(final.map((w) => v.sdkCalls[w.sdk]))].join("\n"),
    },
    () => {
      for (const w of final) if (!(memberBug && w.type === "VLAN_MEMBER" && w.op === "create")) applyHw(st, w);
    },
  );
  return true;
}

/* ============================================================ small helpers */

function mgr(ctx: Ctx, daemon: string, title: string, code: string, kernel?: () => void, from = "config_db") {
  ctx.rec.step({ kind: "control", title, detail: `${daemon} is subscribed to CONFIG_DB keyspace notifications and reacts to the change.`, nodes: [from, daemon, "netdev"], code }, kernel);
}

function appl(ctx: Ctx, from: string, writes: [string, Row | null][], note = "") {
  ctx.rec.step(
    {
      kind: "db",
      title: `${from} writes APPL_DB`,
      detail: `ProducerStateTable → APPL_DB; orchagent's ConsumerStateTable is woken up. ${note}`,
      nodes: [from, "appl_db"],
      code: writes.map(([k, f]) => (f ? `HSET ${k} ${Object.entries(f).map(([a, b]) => `${a} ${b}`).join(" ")}` : `DEL ${k}`)).join("\n"),
    },
    () => {
      for (const [k, f] of writes) f ? setRow(ctx.st, "APPL_DB", k, f) : delRow(ctx.st, "APPL_DB", k);
    },
  );
}

function state(ctx: Ctx, from: string, writes: [string, Row | null][]) {
  ctx.rec.step(
    {
      kind: "db",
      title: "STATE_DB updated",
      detail: "Operational result recorded so other daemons (and show commands) know the object is ready.",
      nodes: [from, "state_db"],
      code: writes.map(([k, f]) => (f ? `HSET ${k} ${Object.entries(f).map(([a, b]) => `${a} ${b}`).join(" ")}` : `DEL ${k}`)).join("\n"),
    },
    () => {
      for (const [k, f] of writes) f ? setRow(ctx.st, "STATE_DB", k, f) : delRow(ctx.st, "STATE_DB", k);
    },
  );
}

function deferred(ctx: Ctx, daemon: string, why: string) {
  ctx.rec.step({
    kind: "error",
    title: `${daemon}: dependency not ready — task deferred`,
    detail: `${why} The entry stays queued and is retried; downstream tables are not updated. (Usually a symptom of an earlier failure.)`,
    nodes: [daemon],
  });
}

const vidOf = (vlan: string) => Number(vlan.replace(/^Vlan/i, ""));
export const memberIsUntagged = (st: SimState, vid: number, port: string) => getRow(st, "HW_VLAN", `${vid}|${port}`)?.mode === "untagged";

/** Interface (kernel view) whose connected subnet contains `ip`. */
export function connectedIf(st: SimState, ip: string): string | undefined {
  for (const k of keysOf(st, "KERNEL", "addr|")) {
    const [, ifn, addr] = k.split("|");
    if (inPrefix(ip, networkOf(addr))) return ifn;
  }
  return undefined;
}

export function localAddrs(st: SimState): { ifn: string; ip: string; prefix: string }[] {
  return keysOf(st, "KERNEL", "addr|").map((k) => {
    const [, ifn, prefix] = k.split("|");
    return { ifn, ip: prefix.split("/")[0], prefix };
  });
}

/* ========================================================== table handlers */

type Handler = (ctx: Ctx, ch: Change) => void;

const vlanHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const name = ch.key;
  const vid = Number(ch.fields?.vlanid ?? vidOf(name));
  if (ch.op === "set") {
    mgr(ctx, "vlanmgrd", `vlanmgrd creates ${name} in the Linux bridge`, `ip link add link Bridge up name ${name} address ${st.routerMac} type vlan id ${vid}\nbridge vlan add vid ${vid} dev Bridge self`, () =>
      setRow(st, "KERNEL", `link|${name}`, { type: "vlan (Bridge)", vid: String(vid), state: "up", mac: st.routerMac }),
    );
    appl(ctx, "vlanmgrd", [[`VLAN_TABLE:${name}`, { admin_status: "up", mtu: "9100", mac: st.routerMac }]]);
    if (!asicProgram(ctx, "appl_db", "VlanOrch (PortsOrch::addVlan)", [{ op: "create", type: "VLAN", id: vlanOid(vid), attrs: { SAI_VLAN_ATTR_VLAN_ID: String(vid) }, sdk: "vlan" }], `VLAN_TABLE:${name}`)) return;
    state(ctx, "vlanmgrd", [[`VLAN_TABLE|${name}`, { state: "ok" }]]);
  } else {
    mgr(ctx, "vlanmgrd", `vlanmgrd removes ${name}`, `ip link del ${name}\nbridge vlan del vid ${vid} dev Bridge self`, () => delRow(st, "KERNEL", `link|${name}`));
    appl(ctx, "vlanmgrd", [[`VLAN_TABLE:${name}`, null]]);
    if (!asicProgram(ctx, "appl_db", "VlanOrch (PortsOrch::removeVlan)", [{ op: "remove", type: "VLAN", id: vlanOid(vid), attrs: {}, sdk: "vlan" }], `DEL VLAN_TABLE:${name}`)) return;
    state(ctx, "vlanmgrd", [[`VLAN_TABLE|${name}`, null]]);
  }
};

const vlanMemberHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const [vlan, port] = ch.key.split("|");
  const vid = vidOf(vlan);
  const tagged = ch.fields?.tagging_mode === "tagged";
  if (ch.op === "set") {
    if (!getRow(st, "STATE_DB", `VLAN_TABLE|${vlan}`)) return deferred(ctx, "vlanmgrd", `${vlan} is not ready in STATE_DB, so the member cannot be added.`);
    mgr(ctx, "vlanmgrd", `vlanmgrd adds ${port} to ${vlan} (${tagged ? "tagged" : "untagged"})`, `bridge vlan add vid ${vid} dev ${port}${tagged ? "" : " pvid untagged"}`, () =>
      setRow(st, "KERNEL", `bridge|${port}|${vid}`, { mode: tagged ? "tagged" : "untagged" }),
    );
    appl(ctx, "vlanmgrd", [[`VLAN_MEMBER_TABLE:${vlan}:${port}`, { tagging_mode: tagged ? "tagged" : "untagged" }]]);
    const writes: AsicWrite[] = [];
    const bp = bridgePortOid(port);
    if (!getRow(st, "ASIC_DB", asicKey("BRIDGE_PORT", bp)))
      writes.push({ op: "create", type: "BRIDGE_PORT", id: bp, attrs: { SAI_BRIDGE_PORT_ATTR_TYPE: "SAI_BRIDGE_PORT_TYPE_PORT", SAI_BRIDGE_PORT_ATTR_PORT_ID: portOid(port), SAI_BRIDGE_PORT_ATTR_ADMIN_STATE: "true" }, sdk: "vlan_member" });
    writes.push({
      op: "create",
      type: "VLAN_MEMBER",
      id: vlanMemberOid(vid, port),
      attrs: { SAI_VLAN_MEMBER_ATTR_VLAN_ID: vlanOid(vid), SAI_VLAN_MEMBER_ATTR_BRIDGE_PORT_ID: bp, SAI_VLAN_MEMBER_ATTR_VLAN_TAGGING_MODE: tagged ? "SAI_VLAN_TAGGING_MODE_TAGGED" : "SAI_VLAN_TAGGING_MODE_UNTAGGED" },
      sdk: "vlan_member",
    });
    if (!tagged)
      writes.push(
        isLag(port)
          ? { op: "set", type: "LAG", id: portOid(port), attrs: { SAI_LAG_ATTR_PORT_VLAN_ID: String(vid) }, sdk: "vlan_member" }
          : { op: "set", type: "PORT", id: portOid(port), attrs: { SAI_PORT_ATTR_PORT_VLAN_ID: String(vid) }, sdk: "vlan_member" },
      );
    if (!asicProgram(ctx, "appl_db", "VlanOrch (PortsOrch::addVlanMember)", writes, `VLAN_MEMBER_TABLE:${vlan}:${port}`)) return;
    state(ctx, "vlanmgrd", [[`VLAN_MEMBER_TABLE|${vlan}|${port}`, { state: "ok" }]]);
  } else {
    const wasUntagged = getRow(st, "APPL_DB", `VLAN_MEMBER_TABLE:${vlan}:${port}`)?.tagging_mode === "untagged";
    mgr(ctx, "vlanmgrd", `vlanmgrd removes ${port} from ${vlan}`, `bridge vlan del vid ${vid} dev ${port}`, () => delRow(st, "KERNEL", `bridge|${port}|${vid}`));
    appl(ctx, "vlanmgrd", [[`VLAN_MEMBER_TABLE:${vlan}:${port}`, null]]);
    const writes: AsicWrite[] = [{ op: "remove", type: "VLAN_MEMBER", id: vlanMemberOid(vid, port), attrs: {}, sdk: "vlan_member" }];
    if (wasUntagged)
      writes.push(
        isLag(port)
          ? { op: "set", type: "LAG", id: portOid(port), attrs: { SAI_LAG_ATTR_PORT_VLAN_ID: "1" }, sdk: "vlan_member" }
          : { op: "set", type: "PORT", id: portOid(port), attrs: { SAI_PORT_ATTR_PORT_VLAN_ID: "1" }, sdk: "vlan_member" },
      );
    const others = keysOf(st, "APPL_DB", "VLAN_MEMBER_TABLE:").some((k) => k.endsWith(`:${port}`));
    if (!others) writes.push({ op: "remove", type: "BRIDGE_PORT", id: bridgePortOid(port), attrs: {}, sdk: "vlan_member" });
    if (!asicProgram(ctx, "appl_db", "VlanOrch (PortsOrch::removeVlanMember)", writes, `DEL VLAN_MEMBER_TABLE:${vlan}:${port}`)) return;
    state(ctx, "vlanmgrd", [[`VLAN_MEMBER_TABLE|${vlan}|${port}`, null]]);
  }
};

/** ASIC link-state notification → orchagent → APPL/STATE oper status (+ LAG / MC-LAG reaction). */
export function portOperFlow(ctx: Ctx, port: string): void {
  const { st } = ctx;
  const oper = getRow(st, "HW_PORT", port)?.oper ?? "down";
  if (getRow(st, "APPL_DB", `PORT_TABLE:${port}`)?.oper_status === oper) return;
  ctx.rec.step(
    {
      kind: "control",
      title: `Link ${oper.toUpperCase()} on ${port}: port-state notification`,
      detail: `The MAC/PCS ${oper === "up" ? "achieved link (SerDes locked, PCS aligned)" : "lost link"}; the ASIC raises an interrupt → SDK → SAI port_state_change notification → syncd → orchagent PortsOrch.`,
      nodes: [`port:${port}`, "phy", "serdes", "macpcs", "asic", "pcie", "drivers", "sdk", "sai", "syncd", "orchagent"],
      asic: ["a_in_serdes", "a_in_mac"],
    },
    () => {
      setRow(st, "APPL_DB", `PORT_TABLE:${port}`, { oper_status: oper });
      setRow(st, "STATE_DB", `PORT_TABLE|${port}`, { netdev_oper_status: oper });
      setRow(st, "KERNEL", `link|${port}`, { carrier: oper });
    },
  );
  lagReevaluate(ctx, port);
}

const portHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const port = ch.key;
  const f = ch.fields ?? {};
  const cmds: string[] = [];
  if (f.admin_status) cmds.push(`ip link set dev ${port} ${f.admin_status}`);
  if (f.mtu) cmds.push(`ip link set dev ${port} mtu ${f.mtu}`);
  if (f.speed) cmds.push(`# speed ${f.speed} → APPL_DB only (netdev has no speed)`);
  if (f.description !== undefined) cmds.push(`# description "${f.description}" stored only`);
  mgr(ctx, "portmgrd", `portmgrd applies ${port} settings`, cmds.join("\n"), () => f.admin_status && setRow(st, "KERNEL", `link|${port}`, { admin: f.admin_status }));
  const af: Row = {};
  for (const k of ["admin_status", "speed", "mtu", "description"]) if (f[k] !== undefined) af[k] = f[k];
  appl(ctx, "portmgrd", [[`PORT_TABLE:${port}`, af]]);
  const attrs: Row = {};
  if (f.admin_status) attrs.SAI_PORT_ATTR_ADMIN_STATE = f.admin_status === "up" ? "true" : "false";
  if (f.speed) attrs.SAI_PORT_ATTR_SPEED = f.speed;
  if (!Object.keys(attrs).length) return;
  if (!asicProgram(ctx, "appl_db", "PortsOrch", [{ op: "set", type: "PORT", id: portOid(port), attrs, sdk: "port" }], `PORT_TABLE:${port}`)) return;
  portOperFlow(ctx, port);
};

/** Shared by INTERFACE / VLAN_INTERFACE / PORTCHANNEL_INTERFACE. */
const intfHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const [ifn, addr] = ch.key.split("|");
  if (!addr) {
    if (ch.op === "set") {
      mgr(ctx, "intfmgrd", `intfmgrd enables L3 on ${ifn}`, `ip link set ${ifn} up   # bind to VRF default`, () => setRow(st, "KERNEL", `link|${ifn}`, { l3: "enabled" }));
      appl(ctx, "intfmgrd", [[`INTF_TABLE:${ifn}`, { mac_addr: st.routerMac }]]);
      const vlan = ifn.startsWith("Vlan");
      const attrs: Row = {
        SAI_ROUTER_INTERFACE_ATTR_VIRTUAL_ROUTER_ID: VR_OID,
        SAI_ROUTER_INTERFACE_ATTR_TYPE: vlan ? "SAI_ROUTER_INTERFACE_TYPE_VLAN" : "SAI_ROUTER_INTERFACE_TYPE_PORT",
        ...(vlan ? { SAI_ROUTER_INTERFACE_ATTR_VLAN_ID: vlanOid(vidOf(ifn)) } : { SAI_ROUTER_INTERFACE_ATTR_PORT_ID: portOid(ifn) }),
        SAI_ROUTER_INTERFACE_ATTR_SRC_MAC_ADDRESS: st.routerMac.toUpperCase(),
        SAI_ROUTER_INTERFACE_ATTR_MTU: "9100",
      };
      if (!asicProgram(ctx, "appl_db", "IntfsOrch", [{ op: "create", type: "ROUTER_INTERFACE", id: rifOid(ifn), attrs, sdk: "rif" }], `INTF_TABLE:${ifn}`)) return;
      state(ctx, "intfmgrd", [[`INTERFACE_TABLE|${ifn}`, { state: "ok" }]]);
    } else {
      appl(ctx, "intfmgrd", [[`INTF_TABLE:${ifn}`, null]]);
      if (!asicProgram(ctx, "appl_db", "IntfsOrch", [{ op: "remove", type: "ROUTER_INTERFACE", id: rifOid(ifn), attrs: {}, sdk: "rif" }], `DEL INTF_TABLE:${ifn}`)) return;
      state(ctx, "intfmgrd", [[`INTERFACE_TABLE|${ifn}`, null]]);
    }
    return;
  }
  const ip = addr.split("/")[0];
  const v6 = isV6(ip);
  const net = networkOf(addr);
  const host = `${ip}/${v6 ? 128 : 32}`;
  if (ch.op === "set") {
    if (!getRow(st, "APPL_DB", `INTF_TABLE:${ifn}`)) return deferred(ctx, "intfmgrd", `INTF_TABLE:${ifn} (the router interface) does not exist yet.`);
    mgr(ctx, "intfmgrd", `intfmgrd adds ${addr} to ${ifn}`, `ip ${v6 ? "-6 " : ""}address add ${addr} dev ${ifn}`, () => {
      setRow(st, "KERNEL", `addr|${ifn}|${addr}`, { family: v6 ? "inet6" : "inet", scope: "global" });
      setRow(st, "KERNEL", `route|${net}`, { dev: ifn, proto: "kernel", scope: "link" });
    });
    ctx.rec.step(
      { kind: "control", title: `zebra learns connected route ${net}`, detail: "zebra hears the kernel address/route via netlink and installs it in the FRR RIB as connected.", nodes: ["netdev", "zebra"] },
      () => setRow(st, "DAEMON", `frr|rib|${net}`, { proto: "connected", via: ifn, selected: "*" }),
    );
    appl(ctx, "intfmgrd", [[`INTF_TABLE:${ifn}:${addr}`, { scope: "global", family: v6 ? "IPv6" : "IPv4" }]]);
    if (
      !asicProgram(
        ctx,
        "appl_db",
        "IntfsOrch (addSubnetRoute + addIp2MeRoute)",
        [
          { op: "create", type: "ROUTE_ENTRY", id: routeKey(net), attrs: { SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION: "SAI_PACKET_ACTION_FORWARD", SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID: rifOid(ifn) }, sdk: "route" },
          { op: "create", type: "ROUTE_ENTRY", id: routeKey(host), attrs: { SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION: "SAI_PACKET_ACTION_FORWARD", SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID: CPU_PORT_OID }, sdk: "route" },
        ],
        `INTF_TABLE:${ifn}:${addr}`,
      )
    )
      return;
    state(ctx, "intfmgrd", [[`INTERFACE_TABLE|${ifn}|${addr}`, { state: "ok" }]]);
  } else {
    mgr(ctx, "intfmgrd", `intfmgrd removes ${addr} from ${ifn}`, `ip address del ${addr} dev ${ifn}`, () => {
      delRow(st, "KERNEL", `addr|${ifn}|${addr}`);
      delRow(st, "KERNEL", `route|${net}`);
      delRow(st, "DAEMON", `frr|rib|${net}`);
    });
    appl(ctx, "intfmgrd", [[`INTF_TABLE:${ifn}:${addr}`, null]]);
    if (
      !asicProgram(
        ctx,
        "appl_db",
        "IntfsOrch",
        [
          { op: "remove", type: "ROUTE_ENTRY", id: routeKey(net), attrs: {}, sdk: "route" },
          { op: "remove", type: "ROUTE_ENTRY", id: routeKey(host), attrs: {}, sdk: "route" },
        ],
        `DEL INTF_TABLE:${ifn}:${addr}`,
      )
    )
      return;
    state(ctx, "intfmgrd", [[`INTERFACE_TABLE|${ifn}|${addr}`, null]]);
  }
};

/** RouteOrch: install a route if its next hop is resolved, otherwise park it (m_toSync). */
export function routeOrchInstall(ctx: Ctx, prefix: string, nexthop: string, ifname: string): void {
  const { st } = ctx;
  if (!getRow(st, "ASIC_DB", asicKey("NEXT_HOP", nhOid(nexthop)))) {
    ctx.rec.step(
      {
        kind: "control",
        title: `RouteOrch: next hop ${nexthop} unresolved — ${prefix} parked`,
        detail: "RouteOrch needs NeighOrch to own the next hop first. The route waits in m_toSync; NeighOrch posts NEIGH_RESOLVE_TABLE so nbrmgrd ARPs for it. It is installed as soon as the neighbour is learned.",
        nodes: ["appl_db", "orchagent"],
      },
      () => {
        if (!st.pendingRoutes.some((r) => r.prefix === prefix)) st.pendingRoutes.push({ prefix, nexthop, ifname });
        setRow(st, "APPL_DB", `NEIGH_RESOLVE_TABLE:${ifname}:${nexthop}`, { mac: "00:00:00:00:00:00" });
      },
    );
    return;
  }
  asicProgram(
    ctx,
    "appl_db",
    "RouteOrch",
    [{ op: "create", type: "ROUTE_ENTRY", id: routeKey(prefix), attrs: { SAI_ROUTE_ENTRY_ATTR_PACKET_ACTION: "SAI_PACKET_ACTION_FORWARD", SAI_ROUTE_ENTRY_ATTR_NEXT_HOP_ID: nhOid(nexthop) }, sdk: "route" }],
    `ROUTE_TABLE:${prefix}`,
  );
}

/** zebra (from bgpd / ospfd / staticd) → kernel + fpmsyncd → APPL_DB ROUTE_TABLE → RouteOrch. */
export function frrRoute(ctx: Ctx, prefix: string, nexthop: string, proto: string, from: string): void {
  const { st } = ctx;
  const ifname = connectedIf(st, nexthop);
  if (!ifname) {
    ctx.rec.step(
      { kind: "error", title: `zebra: ${prefix} via ${nexthop} is inactive`, detail: "The next hop is not on any connected subnet, so zebra cannot resolve it and does not install the route in the FIB.", nodes: [from, "zebra"] },
      () => setRow(st, "DAEMON", `frr|rib|${prefix}`, { proto, via: nexthop, selected: "inactive" }),
    );
    return;
  }
  ctx.rec.step(
    { kind: "control", title: `zebra selects ${prefix} via ${nexthop} (${proto})`, detail: "Best route per prefix across protocols; zebra programs the kernel FIB via netlink and streams it to fpmsyncd over FPM.", nodes: [from, "zebra", "netdev"] },
    () => {
      setRow(st, "DAEMON", `frr|rib|${prefix}`, { proto, via: `${nexthop} (${ifname})`, selected: "*" });
      setRow(st, "KERNEL", `route|${prefix}`, { via: nexthop, dev: ifname, proto });
    },
  );
  appl(ctx, "fpmsyncd", [[`ROUTE_TABLE:${prefix}`, { nexthop, ifname, protocol: proto }]], "(zebra → FPM → fpmsyncd)");
  routeOrchInstall(ctx, prefix, nexthop, ifname);
}

const staticRouteHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const prefix = ch.key.split("|")[1];
  const nh = ch.fields?.nexthop ?? getRow(st, "DAEMON", `frr|rib|${prefix}`)?.via?.split(" ")[0] ?? "";
  if (ch.op === "set") {
    ctx.rec.step({ kind: "control", title: "bgpcfgd renders the static route into FRR", detail: "STATIC_ROUTE in CONFIG_DB is handled inside the bgp container (bgpcfgd / staticd).", nodes: ["config_db", "bgpcfgd", "zebra"], code: `vtysh -c 'configure terminal' -c 'ip route ${prefix} ${nh}'` });
    frrRoute(ctx, prefix, nh, "static", "bgpcfgd");
  } else {
    ctx.rec.step(
      { kind: "control", title: `bgpcfgd removes ${prefix}`, detail: "zebra withdraws it from the kernel and FPM.", nodes: ["config_db", "bgpcfgd", "zebra", "netdev"], code: `vtysh -c 'no ip route ${prefix} ${nh}'` },
      () => {
        delRow(st, "DAEMON", `frr|rib|${prefix}`);
        delRow(st, "KERNEL", `route|${prefix}`);
        st.pendingRoutes = st.pendingRoutes.filter((r) => r.prefix !== prefix);
      },
    );
    appl(ctx, "fpmsyncd", [[`ROUTE_TABLE:${prefix}`, null]]);
    if (getRow(st, "ASIC_DB", asicKey("ROUTE_ENTRY", routeKey(prefix))))
      asicProgram(ctx, "appl_db", "RouteOrch", [{ op: "remove", type: "ROUTE_ENTRY", id: routeKey(prefix), attrs: {}, sdk: "route" }], `DEL ROUTE_TABLE:${prefix}`);
  }
};

const ipMask = (cidr: string) => {
  if (cidr === "any") return undefined;
  const [ip, len] = cidr.split("/");
  const l = Number(len ?? 32);
  const m = l === 0 ? 0 : (0xffffffff << (32 - l)) >>> 0;
  return `${ip}&mask:${[24, 16, 8, 0].map((s) => (m >>> s) & 255).join(".")}`;
};

const aclTableHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const name = ch.key;
  const t = aclTableOid(name);
  const exists = !!getRow(st, "ASIC_DB", asicKey("ACL_TABLE", t));
  const want = ch.op === "set" ? (ch.fields?.ports ?? "").split(",").filter(Boolean) : [];
  const have = keysOf(st, "HW_PORT").filter((p) => getRow(st, "HW_PORT", p)?.acl_in === t);
  const lagHave = keysOf(st, "HW_LAG").filter((p) => getRow(st, "HW_LAG", p)?.acl_in === t);
  const bound = [...have, ...lagHave];
  const writes: AsicWrite[] = [];
  if (ch.op === "set" && !exists)
    writes.push({
      op: "create",
      type: "ACL_TABLE",
      id: t,
      attrs: { SAI_ACL_TABLE_ATTR_ACL_STAGE: "SAI_ACL_STAGE_INGRESS", SAI_ACL_TABLE_ATTR_FIELD_SRC_IP: "true", SAI_ACL_TABLE_ATTR_FIELD_DST_IP: "true", SAI_ACL_TABLE_ATTR_FIELD_IP_PROTOCOL: "true", SAI_ACL_TABLE_ATTR_FIELD_L4_DST_PORT: "true", NAME: name },
      sdk: "acl",
    });
  const bindW = (p: string, val: string): AsicWrite =>
    isLag(p) ? { op: "set", type: "LAG", id: portOid(p), attrs: { SAI_LAG_ATTR_INGRESS_ACL: val }, sdk: "acl" } : { op: "set", type: "PORT", id: portOid(p), attrs: { SAI_PORT_ATTR_INGRESS_ACL: val }, sdk: "acl" };
  for (const p of want) if (!bound.includes(p)) writes.push(bindW(p, t));
  for (const p of bound) if (!want.includes(p)) writes.push(bindW(p, "oid:0x0"));
  if (ch.op === "del" && exists) writes.push({ op: "remove", type: "ACL_TABLE", id: t, attrs: {}, sdk: "acl" });
  ctx.rec.step({ kind: "control", title: "AclOrch reads ACL_TABLE directly from CONFIG_DB", detail: "ACLs have no *mgrd: orchagent's AclOrch subscribes to CONFIG_DB ACL_TABLE / ACL_RULE itself.", nodes: ["config_db", "orchagent"] });
  if (!asicProgram(ctx, "config_db", "AclOrch", writes, `ACL_TABLE|${name}`)) return;
  state(ctx, "orchagent", [[`ACL_TABLE_TABLE|${name}`, ch.op === "set" ? { status: "Active" } : null]]);
};

const aclRuleHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const [table, rule] = ch.key.split("|");
  const t = aclTableOid(table);
  const e = aclEntryOid(table, rule);
  if (ch.op === "set") {
    if (!getRow(st, "ASIC_DB", asicKey("ACL_TABLE", t))) return deferred(ctx, "orchagent", `AclOrch: ACL table ${table} does not exist in ASIC_DB.`);
    const f = ch.fields ?? {};
    const attrs: Row = { SAI_ACL_ENTRY_ATTR_TABLE_ID: t, SAI_ACL_ENTRY_ATTR_PRIORITY: f.PRIORITY, NAME: `${table}|${rule}` };
    if (f.SRC_IP) attrs.SAI_ACL_ENTRY_ATTR_FIELD_SRC_IP = ipMask(f.SRC_IP)!;
    if (f.DST_IP) attrs.SAI_ACL_ENTRY_ATTR_FIELD_DST_IP = ipMask(f.DST_IP)!;
    if (f.IP_PROTOCOL) attrs.SAI_ACL_ENTRY_ATTR_FIELD_IP_PROTOCOL = `${f.IP_PROTOCOL}&mask:0xff`;
    if (f.L4_DST_PORT) attrs.SAI_ACL_ENTRY_ATTR_FIELD_L4_DST_PORT = `${f.L4_DST_PORT}&mask:0xffff`;
    attrs.SAI_ACL_ENTRY_ATTR_ACTION_PACKET_ACTION = f.PACKET_ACTION === "DROP" ? "SAI_PACKET_ACTION_DROP" : "SAI_PACKET_ACTION_FORWARD";
    ctx.rec.step({ kind: "control", title: `AclOrch picks up ACL_RULE ${table}|${rule}`, detail: "Rule fields are converted to TCAM key/mask pairs plus an action and a counter.", nodes: ["config_db", "orchagent"] });
    if (!asicProgram(ctx, "config_db", "AclOrch", [{ op: "create", type: "ACL_ENTRY", id: e, attrs, sdk: "acl" }], `ACL_RULE|${table}|${rule}`)) return;
    state(ctx, "orchagent", [[`ACL_RULE_TABLE|${table}|${rule}`, { status: "Active" }]]);
  } else {
    ctx.rec.step({ kind: "control", title: `AclOrch removes ${table}|${rule}`, detail: "", nodes: ["config_db", "orchagent"] });
    if (!asicProgram(ctx, "config_db", "AclOrch", [{ op: "remove", type: "ACL_ENTRY", id: e, attrs: {}, sdk: "acl" }], `DEL ACL_RULE|${table}|${rule}`)) return;
    state(ctx, "orchagent", [[`ACL_RULE_TABLE|${table}|${rule}`, null]]);
  }
};

/** sflowmgrd default rate = port speed in bit/s ÷ 1e6, i.e. the speed in Mb/s (100G → 1-in-100000). */
const defaultRate = (st: SimState, port: string) => getRow(st, "HW_PORT", port)?.speed ?? "100000";

function sflowSync(ctx: Ctx): void {
  const { st } = ctx;
  const enabled = getRow(st, "CONFIG_DB", "SFLOW|global")?.admin_state === "up";
  const applWrites: [string, Row | null][] = [[`SFLOW_TABLE:global`, enabled ? { admin_state: "up" } : null]];
  const writes: AsicWrite[] = [];
  const rates = new Map<string, string>();
  for (const p of PORT_NAMES) {
    const cfg = getRow(st, "CONFIG_DB", `SFLOW_SESSION|${p}`);
    const want = enabled && cfg?.admin_state !== "down" ? (cfg?.sample_rate ?? defaultRate(st, p)) : undefined;
    const cur = getRow(st, "APPL_DB", `SFLOW_SESSION_TABLE:${p}`)?.sample_rate;
    if (want) rates.set(p, want);
    if (want === cur) continue;
    applWrites.push([`SFLOW_SESSION_TABLE:${p}`, want ? { admin_state: "up", sample_rate: want } : null]);
    writes.push({ op: "set", type: "PORT", id: portOid(p), attrs: { SAI_PORT_ATTR_INGRESS_SAMPLEPACKET_ENABLE: want ? samplerOid(Number(want)) : "oid:0x0" }, sdk: "sampler" });
  }
  const neededRates = new Set(rates.values());
  const existing = keysOf(st, "ASIC_DB", asicKey("SAMPLEPACKET", "")).map((k) => k.split(":").slice(-2).join(":"));
  const creates: AsicWrite[] = [];
  for (const r of neededRates) {
    const o = samplerOid(Number(r));
    if (!existing.includes(o)) creates.push({ op: "create", type: "SAMPLEPACKET", id: o, attrs: { SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE: r, SAI_SAMPLEPACKET_ATTR_TYPE: "SAI_SAMPLEPACKET_TYPE_SLOW_PATH" }, sdk: "sampler" });
  }
  const removes: AsicWrite[] = existing.filter((o) => !neededRates.has(String(oidNum(o)))).map((o) => ({ op: "remove", type: "SAMPLEPACKET", id: o, attrs: {}, sdk: "sampler" }));
  mgr(ctx, "sflowmgrd", `sflowmgrd ${enabled ? "computes per-port sampling" : "sFlow disabled — clears sessions"}`, enabled ? `${rates.size} ports sampled (speed-based default rate = speed/1e6, overrides from SFLOW_SESSION)` : "all sessions removed", undefined);
  appl(ctx, "sflowmgrd", applWrites);
  asicProgram(ctx, "appl_db", "SflowOrch (one SAMPLEPACKET per distinct rate)", [...creates, ...writes, ...removes], "SFLOW_SESSION_TABLE");
}

const sflowHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "SFLOW_COLLECTOR") {
    ctx.rec.step(
      { kind: "control", title: `hsflowd ${ch.op === "set" ? "adds" : "removes"} collector ${ch.key}`, detail: "hsflowd (sflow container) re-reads CONFIG_DB and (re)opens its UDP export socket — no ASIC involvement.", nodes: ["config_db", "hsflowd"], code: ch.op === "set" ? `collector { ip=${ch.fields?.collector_ip} udpport=${ch.fields?.collector_port ?? 6343} }` : "" },
      () => (ch.op === "set" ? setRow(st, "DAEMON", `hsflowd|collector|${ch.key}`, { ip: ch.fields!.collector_ip, port: ch.fields!.collector_port ?? "6343" }) : delRow(st, "DAEMON", `hsflowd|collector|${ch.key}`)),
    );
    return;
  }
  if (ch.table === "SFLOW" && ch.op === "set")
    ctx.rec.step({ kind: "control", title: "hsflowd started (sflow container)", detail: "Receives sampled packets from the ASIC (psample / KNET) and exports sFlow v5.", nodes: ["config_db", "hsflowd"] }, () =>
      setRow(st, "DAEMON", "hsflowd|global", { admin_state: ch.fields?.admin_state ?? "up", polling_interval: ch.fields?.polling_interval ?? "20" }),
    );
  sflowSync(ctx);
};

const bgpHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "BGP_GLOBALS") {
    const f = ch.fields ?? {};
    ctx.rec.step(
      { kind: "control", title: `bgpcfgd → bgpd: router bgp ${f.local_asn ?? ""}`, detail: "Control-plane only: nothing is programmed in the ASIC until routes are learned.", nodes: ["config_db", "bgpcfgd", "bgpd"], code: ch.op === "set" ? `router bgp ${f.local_asn}${f.router_id ? `\n bgp router-id ${f.router_id}` : ""}` : "no router bgp" },
      () => (ch.op === "set" ? setRow(st, "DAEMON", "bgp|global", { asn: f.local_asn, router_id: f.router_id ?? "" }) : delRow(st, "DAEMON", "bgp|global")),
    );
  } else {
    const peer = ch.key.split("|")[1];
    ctx.rec.step(
      { kind: "control", title: `bgpcfgd → bgpd: neighbor ${peer}`, detail: "bgpd starts the session FSM (Idle → Connect/Active). It needs TCP 179 packets from the peer, which the ASIC traps to the CPU.", nodes: ["config_db", "bgpcfgd", "bgpd"], code: ch.op === "set" ? `neighbor ${peer} remote-as ${ch.fields?.asn}` : `no neighbor ${peer}` },
      () => (ch.op === "set" ? setRow(st, "DAEMON", `bgp|neighbor|${peer}`, { remote_as: ch.fields!.asn, state: "Active", pfx_rcvd: "0" }) : delRow(st, "DAEMON", `bgp|neighbor|${peer}`)),
    );
  }
};

const ospfHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "OSPFV2_ROUTER") {
    ctx.rec.step(
      { kind: "control", title: "frrcfgd/bgpcfgd → ospfd: router ospf", detail: "ospfd starts; interfaces join when a network statement covers them.", nodes: ["config_db", "bgpcfgd", "ospfd"], code: ch.op === "set" ? `router ospf${ch.fields?.router_id ? `\n ospf router-id ${ch.fields.router_id}` : ""}` : "no router ospf" },
      () => (ch.op === "set" ? setRow(st, "DAEMON", "ospf|global", { router_id: ch.fields?.router_id ?? "" }) : delRow(st, "DAEMON", "ospf|global")),
    );
  } else {
    const [, area, net] = ch.key.split("|");
    ctx.rec.step(
      { kind: "control", title: `ospfd: network ${net} area ${area}`, detail: "Interfaces in this subnet start sending OSPF hellos to 224.0.0.5 (CPU-originated).", nodes: ["config_db", "bgpcfgd", "ospfd"], code: `network ${net} area ${area}` },
      () => (ch.op === "set" ? setRow(st, "DAEMON", `ospf|network|${net}`, { area }) : delRow(st, "DAEMON", `ospf|network|${net}`)),
    );
  }
};

const vxlanHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "VXLAN_TUNNEL") {
    const src = ch.fields?.src_ip ?? getRow(st, "HW_TUNNEL", "vtep")?.src ?? "";
    const id = tunnelOid(ch.key);
    if (ch.op === "set") {
      mgr(ctx, "vxlanmgrd", `vxlanmgrd creates VTEP ${ch.key} (${src})`, `# VTEP source ${src}; per-VNI vxlan netdevs are created when maps are added`, () => setRow(st, "KERNEL", `link|${ch.key}`, { type: "vtep", local: src }));
      appl(ctx, "vxlanmgrd", [[`VXLAN_TUNNEL_TABLE:${ch.key}`, { src_ip: src }]]);
      asicProgram(
        ctx,
        "appl_db",
        "VxlanTunnelOrch",
        [
          { op: "create", type: "TUNNEL", id, attrs: { SAI_TUNNEL_ATTR_TYPE: "SAI_TUNNEL_TYPE_VXLAN", SAI_TUNNEL_ATTR_ENCAP_SRC_IP: src }, sdk: "tunnel" },
          { op: "create", type: "TUNNEL_TERM_TABLE_ENTRY", id: `${id}#${src}`, attrs: { SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_TYPE: "SAI_TUNNEL_TERM_TABLE_ENTRY_TYPE_P2MP", SAI_TUNNEL_TERM_TABLE_ENTRY_ATTR_DST_IP: src }, sdk: "tunnel" },
        ],
        `VXLAN_TUNNEL_TABLE:${ch.key}`,
      );
    } else {
      appl(ctx, "vxlanmgrd", [[`VXLAN_TUNNEL_TABLE:${ch.key}`, null]]);
      asicProgram(
        ctx,
        "appl_db",
        "VxlanTunnelOrch",
        [
          { op: "remove", type: "TUNNEL_TERM_TABLE_ENTRY", id: `${id}#${src}`, attrs: {}, sdk: "tunnel" },
          { op: "remove", type: "TUNNEL", id, attrs: {}, sdk: "tunnel" },
        ],
        `DEL VXLAN_TUNNEL_TABLE:${ch.key}`,
      );
    }
    return;
  }
  const [vtep, map] = ch.key.split("|");
  const m = /^map_(\d+)_Vlan(\d+)$/.exec(map)!;
  const [vni, vid] = [m[1], m[2]];
  const id = `${tunnelOid(vtep)}#${vni}#${vid}`;
  if (ch.op === "set") {
    mgr(ctx, "vxlanmgrd", `vxlanmgrd maps VNI ${vni} ↔ Vlan${vid}`, `ip link add ${vtep}-${vid} type vxlan id ${vni} local <src> dstport 4789\nip link set ${vtep}-${vid} master Bridge\nbridge vlan add vid ${vid} dev ${vtep}-${vid} pvid untagged`, () =>
      setRow(st, "KERNEL", `link|${vtep}-${vid}`, { type: "vxlan", vni }),
    );
    appl(ctx, "vxlanmgrd", [[`VXLAN_TUNNEL_MAP_TABLE:${vtep}:${map}`, { vni, vlan: `Vlan${vid}` }]]);
    asicProgram(ctx, "appl_db", "VxlanTunnelMapOrch", [{ op: "create", type: "TUNNEL_MAP_ENTRY", id, attrs: { SAI_TUNNEL_MAP_ENTRY_ATTR_TUNNEL_MAP_TYPE: "SAI_TUNNEL_MAP_TYPE_VNI_TO_VLAN_ID", SAI_TUNNEL_MAP_ENTRY_ATTR_VNI_ID_KEY: vni, SAI_TUNNEL_MAP_ENTRY_ATTR_VLAN_ID_VALUE: vid }, sdk: "tunnel" }], `VXLAN_TUNNEL_MAP_TABLE:${vtep}:${map}`);
  } else {
    appl(ctx, "vxlanmgrd", [[`VXLAN_TUNNEL_MAP_TABLE:${vtep}:${map}`, null]]);
    asicProgram(ctx, "appl_db", "VxlanTunnelMapOrch", [{ op: "remove", type: "TUNNEL_MAP_ENTRY", id, attrs: {}, sdk: "tunnel" }], `DEL VXLAN_TUNNEL_MAP_TABLE:${vtep}:${map}`);
  }
};

const portchannelHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "PORTCHANNEL") {
    const lag = ch.key;
    if (ch.op === "set") {
      mgr(ctx, "teamd", `teammgrd starts teamd for ${lag}`, `teamd -r -t ${lag} -c '{"runner":{"name":"lacp","active":true,"fast_rate":false}}'`, () => setRow(st, "KERNEL", `link|${lag}`, { type: "team", state: "down" }));
      appl(ctx, "teamd", [[`LAG_TABLE:${lag}`, { admin_status: "up", mtu: "9100", oper_status: "down" }]], "(teamsyncd)");
      if (!asicProgram(ctx, "appl_db", "PortsOrch::addLag", [{ op: "create", type: "LAG", id: portOid(lag), attrs: {}, sdk: "lag" }], `LAG_TABLE:${lag}`)) return;
      state(ctx, "teamd", [[`LAG_TABLE|${lag}`, { state: "ok" }]]);
    } else {
      mgr(ctx, "teamd", `teammgrd stops ${lag}`, `teamd -k -t ${lag}`, () => delRow(st, "KERNEL", `link|${lag}`));
      appl(ctx, "teamd", [[`LAG_TABLE:${lag}`, null]]);
      if (!asicProgram(ctx, "appl_db", "PortsOrch::removeLag", [{ op: "remove", type: "LAG", id: portOid(lag), attrs: {}, sdk: "lag" }], `DEL LAG_TABLE:${lag}`)) return;
      state(ctx, "teamd", [[`LAG_TABLE|${lag}`, null]]);
    }
    return;
  }
  const [lag, port] = ch.key.split("|");
  if (ch.op === "set") {
    mgr(ctx, "teamd", `teammgrd adds ${port} to ${lag}`, `teamdctl ${lag} port add ${port}   # LACPDUs exchanged (simulated partner)`, () => setRow(st, "KERNEL", `link|${port}`, { master: lag }));
    appl(ctx, "teamd", [[`LAG_MEMBER_TABLE:${lag}:${port}`, { status: "enabled" }]], "(teamsyncd)");
    if (!asicProgram(ctx, "appl_db", "PortsOrch::addLagMember", [{ op: "create", type: "LAG_MEMBER", id: `${lag}#${port}`, attrs: { SAI_LAG_MEMBER_ATTR_LAG_ID: portOid(lag), SAI_LAG_MEMBER_ATTR_PORT_ID: portOid(port) }, sdk: "lag" }], `LAG_MEMBER_TABLE:${lag}:${port}`)) return;
    state(ctx, "teamd", [[`LAG_MEMBER_TABLE|${lag}|${port}`, { state: "ok" }]]);
  } else {
    mgr(ctx, "teamd", `teammgrd removes ${port} from ${lag}`, `teamdctl ${lag} port remove ${port}`, () => setRow(st, "KERNEL", `link|${port}`, { master: "" }));
    appl(ctx, "teamd", [[`LAG_MEMBER_TABLE:${lag}:${port}`, null]]);
    if (!asicProgram(ctx, "appl_db", "PortsOrch::removeLagMember", [{ op: "remove", type: "LAG_MEMBER", id: `${lag}#${port}`, attrs: {}, sdk: "lag" }], `DEL LAG_MEMBER_TABLE:${lag}:${port}`)) return;
    state(ctx, "teamd", [[`LAG_MEMBER_TABLE|${lag}|${port}`, null]]);
  }
  lagStatus(ctx, lag);
};

/** teamd/teamsyncd publish LAG oper state once membership/links change. */
function lagStatus(ctx: Ctx, lag: string): void {
  const { st } = ctx;
  const hw = getRow(st, "HW_LAG", lag)?.oper ?? "down";
  if (getRow(st, "APPL_DB", `LAG_TABLE:${lag}`)?.oper_status === hw) return;
  appl(ctx, "teamd", [[`LAG_TABLE:${lag}`, { oper_status: hw }]], `(teamsyncd: ${lag} is now ${hw})`);
  ctx.rec.step({ kind: "db", title: `STATE_DB LAG_TABLE|${lag} oper ${hw}`, detail: "", nodes: ["teamd", "state_db"] }, () => {
    setRow(st, "STATE_DB", `LAG_TABLE|${lag}`, { oper_status: hw });
    setRow(st, "KERNEL", `link|${lag}`, { state: hw });
  });
}

/** Port link change → LAG members → MC-LAG failover (iccpd re-points MACs to the peer-link). */
export function lagReevaluate(ctx: Ctx, port: string): void {
  const { st, rec } = ctx;
  const lags = keysOf(st, "HW_LAG").filter((k) => k.endsWith(`|${port}`)).map((k) => k.split("|")[0]);
  for (const lag of lags) {
    const before = getRow(st, "APPL_DB", `LAG_TABLE:${lag}`)?.oper_status;
    const portUp = getRow(st, "HW_PORT", port)?.oper === "up";
    rec.step({ kind: "control", title: `teamd: ${port} ${portUp ? "rejoins" : "leaves"} ${lag}`, detail: `The kernel netdev carrier went ${portUp ? "up" : "down"}; teamd's LACP runner ${portUp ? "re-enables" : "disables"} the member and teamsyncd tells orchagent.`, nodes: ["netdev", "teamd", "appl_db"] }, () =>
      setRow(st, "APPL_DB", `LAG_MEMBER_TABLE:${lag}:${port}`, { status: portUp ? "enabled" : "disabled" }),
    );
    asicProgram(ctx, "appl_db", "PortsOrch (LAG member state)", [{ op: "set", type: "LAG_MEMBER", id: `${lag}#${port}`, attrs: { SAI_LAG_MEMBER_ATTR_EGRESS_DISABLE: portUp ? "false" : "true", SAI_LAG_MEMBER_ATTR_INGRESS_DISABLE: portUp ? "false" : "true" }, sdk: "lag" }], `LAG_MEMBER_TABLE:${lag}:${port}`);
    lagStatus(ctx, lag);
    const after = getRow(st, "HW_LAG", lag)?.oper;
    if (before !== after) mclagFailover(ctx, lag, after === "up");
  }
}

function mclagFailover(ctx: Ctx, lag: string, up: boolean): void {
  const { st, rec } = ctx;
  const domKey = keysOf(st, "CONFIG_DB", "MCLAG_INTERFACE|").find((k) => k.endsWith(`|${lag}`));
  if (!domKey) return;
  const domain = domKey.split("|")[1];
  const peerLink = getRow(st, "CONFIG_DB", `MCLAG_DOMAIN|${domain}`)?.peer_link;
  if (!peerLink) return;
  rec.step(
    {
      kind: "control",
      title: up ? `iccpd: ${lag} back up — MACs return to ${lag}` : `iccpd: MC-LAG member ${lag} DOWN — failover to peer-link ${peerLink}`,
      detail: up
        ? "iccpd tells the peer via ICCP; the peer re-isolates its copy of the MC-LAG and local MACs point at the local PortChannel again."
        : "iccpd informs the peer over ICCP (TCP 8888). The peer lifts peer-link isolation for its copy of this MC-LAG so it can deliver the traffic, and locally the MACs learned on the dead PortChannel are re-pointed to the peer-link.",
      nodes: ["teamd", "iccpd"],
    },
    () => setRow(st, "STATE_DB", `MCLAG_LOCAL_INTF_TABLE|${lag}`, { oper_status: up ? "up" : "down", port_isolate_peer_link: up ? "true" : "false" }),
  );
  const target = up ? lag : peerLink;
  const from = up ? peerLink : lag;
  const macs = keysOf(st, "HW_FDB").filter((k) => {
    const r = getRow(st, "HW_FDB", k)!;
    return up ? r.port === from && getRow(st, "DAEMON", `mclag|redirect|${k}`) : r.port === from;
  });
  if (!macs.length) {
    rec.step({ kind: "control", title: "iccpd: no MACs to move", detail: "Nothing has been learned on this MC-LAG yet.", nodes: ["iccpd"] });
    return;
  }
  const applW: [string, Row | null][] = macs.map((k) => {
    const [vid, mac] = k.split("|");
    return [`FDB_TABLE:Vlan${vid}:${mac}`, { port: target, type: "dynamic" }];
  });
  appl(ctx, "iccpd", applW, "(mclagsyncd)");
  rec.step({ kind: "control", title: "FdbOrch re-points MACs", detail: "", nodes: ["appl_db", "orchagent"] }, () => {
    for (const k of macs) up ? delRow(st, "DAEMON", `mclag|redirect|${k}`) : setRow(st, "DAEMON", `mclag|redirect|${k}`, { original: lag });
  });
  asicProgram(
    ctx,
    "appl_db",
    "FdbOrch",
    macs.map((k) => {
      const [vid, mac] = k.split("|");
      return { op: "set", type: "FDB_ENTRY", id: fdbKey(Number(vid), mac), attrs: { SAI_FDB_ENTRY_ATTR_TYPE: "SAI_FDB_ENTRY_TYPE_DYNAMIC", SAI_FDB_ENTRY_ATTR_BRIDGE_PORT_ID: bridgePortOid(target) }, sdk: "fdb" } as AsicWrite;
    }),
    "FDB_TABLE (MC-LAG redirect)",
  );
  rec.step({ kind: "db", title: "STATE_DB FDB_TABLE updated", detail: "", nodes: ["orchagent", "state_db"] }, () => {
    for (const k of macs) {
      const [vid, mac] = k.split("|");
      setRow(st, "STATE_DB", `FDB_TABLE|Vlan${vid}:${mac}`, { port: target, type: "dynamic" });
    }
  });
}

const mclagHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  if (ch.table === "MCLAG_DOMAIN") {
    // fields arrive one per command; the domain is complete only once CONFIG_DB has all of them
    const f = getRow(st, "CONFIG_DB", `MCLAG_DOMAIN|${ch.key}`) ?? {};
    if (ch.op === "set") {
      if (!f.peer_ip || !f.source_ip || !f.peer_link) {
        ctx.rec.step({ kind: "control", title: `iccpd: domain ${ch.key} incomplete`, detail: "Needs source-ip, peer-ip and peer-link before the ICCP session can start.", nodes: ["config_db", "iccpd"] }, () =>
          setRow(st, "DAEMON", `mclag|${ch.key}`, { session: "down" }),
        );
        return;
      }
      const role = (ip4(f.source_ip) ?? 0) < (ip4(f.peer_ip) ?? 0) ? "active" : "standby";
      ctx.rec.step(
        { kind: "control", title: `iccpd: ICCP session to ${f.peer_ip} UP (${role})`, detail: `TCP 8888 to the peer over peer-link ${f.peer_link} (peer switch is simulated). Lower source IP takes the active role.`, nodes: ["config_db", "iccpd", "netdev"] },
        () => setRow(st, "DAEMON", `mclag|${ch.key}`, { session: "OK", role, peer: f.peer_ip, peer_link: f.peer_link }),
      );
      state(ctx, "iccpd", [[`MCLAG_TABLE|${ch.key}`, { oper_status: "up", role }]]);
    } else {
      ctx.rec.step({ kind: "control", title: `iccpd: domain ${ch.key} removed`, detail: "", nodes: ["config_db", "iccpd"] }, () => delRow(st, "DAEMON", `mclag|${ch.key}`));
      state(ctx, "iccpd", [[`MCLAG_TABLE|${ch.key}`, null]]);
    }
    return;
  }
  const [domain, lag] = ch.key.split("|");
  const peerLink = getRow(st, "CONFIG_DB", `MCLAG_DOMAIN|${domain}`)?.peer_link ?? "";
  appl(ctx, "iccpd", [[`ISOLATION_GROUP_TABLE:IG_ISO_PRT`, ch.op === "set" ? { DESCRIPTION: "Isolation group for MCLAG", TYPE: "bridge-port", PORTS: peerLink, MEMBERS: lag } : null]], "(mclagsyncd: block peer-link → MC-LAG member traffic while both sides are up)");
  asicProgram(
    ctx,
    "appl_db",
    "IsoGrpOrch",
    [
      ...(ch.op === "set" ? [{ op: "create", type: "ISOLATION_GROUP", id: oid(OT.ISOLATION_GROUP, 1), attrs: { SAI_ISOLATION_GROUP_ATTR_TYPE: "SAI_ISOLATION_GROUP_TYPE_BRIDGE_PORT" }, sdk: "isolation" } as AsicWrite] : []),
      { op: ch.op === "set" ? "create" : "remove", type: "ISOLATION_GROUP_MEMBER", id: `${oid(OT.ISOLATION_GROUP, 1)}#${lag}`, attrs: { SAI_ISOLATION_GROUP_MEMBER_ATTR_ISOLATION_GROUP_ID: oid(OT.ISOLATION_GROUP, 1), SAI_ISOLATION_GROUP_MEMBER_ATTR_ISOLATION_OBJECT: bridgePortOid(lag), PEER_LINK: peerLink }, sdk: "isolation" },
    ],
    "ISOLATION_GROUP_TABLE",
  );
  state(ctx, "iccpd", [[`MCLAG_LOCAL_INTF_TABLE|${lag}`, ch.op === "set" ? { oper_status: getRow(st, "HW_LAG", lag)?.oper ?? "down", port_isolate_peer_link: "true" } : null]]);
};

/** MirrorOrch reads MIRROR_SESSION straight from CONFIG_DB (SPAN = local mirror to a monitor port). */
const mirrorHandler: Handler = (ctx, ch) => {
  const { st } = ctx;
  const old = getRow(st, "HW_MIRROR", ch.key);
  const id = oid(OT.MIRROR_SESSION, strHash(ch.key));
  const f = ch.fields ?? {};
  const bind = (port: string, dir: string, val: string): AsicWrite[] => [
    ...(dir !== "tx" ? [{ op: "set", type: "PORT", id: portOid(port), attrs: { SAI_PORT_ATTR_INGRESS_MIRROR_SESSION: val }, sdk: "port" } as AsicWrite] : []),
    ...(dir !== "rx" ? [{ op: "set", type: "PORT", id: portOid(port), attrs: { SAI_PORT_ATTR_EGRESS_MIRROR_SESSION: val }, sdk: "port" } as AsicWrite] : []),
  ];
  ctx.rec.step({ kind: "control", title: `MirrorOrch picks up MIRROR_SESSION|${ch.key}`, detail: "Mirror sessions have no *mgrd: orchagent's MirrorOrch subscribes to CONFIG_DB directly.", nodes: ["config_db", "orchagent"] });
  const writes: AsicWrite[] = [];
  if (old) writes.push(...bind(old.src, old.direction.toLowerCase(), "0:null"), { op: "remove", type: "MIRROR_SESSION", id, attrs: { NAME: ch.key }, sdk: "port" });
  if (ch.op === "set")
    writes.push(
      { op: "create", type: "MIRROR_SESSION", id, attrs: { SAI_MIRROR_SESSION_ATTR_TYPE: "SAI_MIRROR_SESSION_TYPE_LOCAL", SAI_MIRROR_SESSION_ATTR_MONITOR_PORT: portOid(f.dst_port), NAME: ch.key, SRC: f.src_port, DIRECTION: f.direction.toLowerCase() }, sdk: "port" },
      ...bind(f.src_port, f.direction.toLowerCase(), `1:${id}`),
    );
  if (!asicProgram(ctx, "config_db", "MirrorOrch", writes, `MIRROR_SESSION|${ch.key}`)) return;
  state(ctx, "orchagent", [[`MIRROR_SESSION_TABLE|${ch.key}`, ch.op === "set" ? { status: "active" } : null]]);
};

export const HANDLERS: Record<string, Handler> = {
  MIRROR_SESSION: mirrorHandler,
  VLAN: vlanHandler,
  VLAN_MEMBER: vlanMemberHandler,
  PORT: portHandler,
  INTERFACE: intfHandler,
  VLAN_INTERFACE: intfHandler,
  PORTCHANNEL_INTERFACE: intfHandler,
  STATIC_ROUTE: staticRouteHandler,
  ACL_TABLE: aclTableHandler,
  ACL_RULE: aclRuleHandler,
  SFLOW: sflowHandler,
  SFLOW_SESSION: sflowHandler,
  SFLOW_COLLECTOR: sflowHandler,
  BGP_GLOBALS: bgpHandler,
  BGP_NEIGHBOR: bgpHandler,
  OSPFV2_ROUTER: ospfHandler,
  OSPFV2_ROUTER_AREA_NETWORK: ospfHandler,
  VXLAN_TUNNEL: vxlanHandler,
  VXLAN_TUNNEL_MAP: vxlanHandler,
  PORTCHANNEL: portchannelHandler,
  PORTCHANNEL_MEMBER: portchannelHandler,
  MCLAG_DOMAIN: mclagHandler,
  MCLAG_INTERFACE: mclagHandler,
};

/* ===================================================== data-plane notifications */

/** Hardware learned a MAC: SDK callback → SAI fdb_event → syncd (ASIC_DB) → FdbOrch (STATE_DB). */
export function fdbLearnFlow(ctx: Ctx, vid: number, mac: string, port: string, wrong: boolean): void {
  const { st, rec } = ctx;
  rec.step({
    kind: wrong ? "error" : "control",
    fault: wrong ? "incorrect_fdb" : undefined,
    title: `FDB learn event: ${mac} on ${port} (VLAN ${vid})`,
    detail: wrong
      ? "INJECTED: the learning engine recorded the MAC against the WRONG port. The bad entry now propagates to ASIC_DB and STATE_DB, and known-unicast traffic follows it."
      : "Learning happened in hardware at line rate. The ASIC raises an FDB event → SDK callback → SAI fdb_event notification → syncd.",
    nodes: ["asic", "pcie", "drivers", "sdk", "sai", "syncd"],
    asic: ["a_l2"],
  });
  const vtep = port.startsWith("VTEP:") ? port.slice(5) : undefined;
  rec.step(
    { kind: "db", title: "syncd writes the learned entry into ASIC_DB and notifies orchagent", detail: "syncd inserts learned FDB entries into ASIC_STATE itself and publishes them on the NOTIFICATIONS channel.", nodes: ["syncd", "asic_db", "orchagent"], code: `HSET ${asicKey("FDB_ENTRY", fdbKey(vid, mac))}` },
    () =>
      setRow(st, "ASIC_DB", asicKey("FDB_ENTRY", fdbKey(vid, mac)), {
        SAI_FDB_ENTRY_ATTR_TYPE: "SAI_FDB_ENTRY_TYPE_DYNAMIC",
        ...(vtep ? { SAI_FDB_ENTRY_ATTR_ENDPOINT_IP: vtep } : { SAI_FDB_ENTRY_ATTR_BRIDGE_PORT_ID: bridgePortOid(port) }),
      }, true),
  );
  rec.step({ kind: "db", title: "FdbOrch records it in STATE_DB FDB_TABLE", detail: "`show mac address-table` and EVPN (fdbsyncd) read this.", nodes: ["orchagent", "state_db"] }, () =>
    setRow(st, "STATE_DB", `FDB_TABLE|Vlan${vid}:${mac}`, { port, type: "dynamic" }),
  );
}

/** Kernel learned a neighbour (from a trapped ARP/ND): neighsyncd → NeighOrch → ASIC. Retries parked routes. */
export function neighLearnFlow(ctx: Ctx, ifn: string, ip: string, mac: string): void {
  const { st, rec } = ctx;
  if (getRow(st, "KERNEL", `neigh|${ip}`)?.lladdr === mac && getRow(st, "HW_NEIGH", ip)) return;
  const v6 = isV6(ip);
  rec.step({ kind: "cpu", title: `Kernel ${v6 ? "ND" : "ARP"} table: ${ip} → ${mac} (${ifn})`, detail: "The Linux neighbour table is updated by the kernel's own ARP/ND processing of the trapped packet.", nodes: ["netdev"] }, () =>
    setRow(st, "KERNEL", `neigh|${ip}`, { lladdr: mac, dev: ifn, state: "REACHABLE" }),
  );
  rec.step({ kind: "db", title: "neighsyncd (netlink RTM_NEWNEIGH) → APPL_DB NEIGH_TABLE", detail: "", nodes: ["netdev", "neighsyncd", "appl_db"], code: `HSET NEIGH_TABLE:${ifn}:${ip} neigh ${mac} family ${v6 ? "IPv6" : "IPv4"}` }, () => {
    setRow(st, "APPL_DB", `NEIGH_TABLE:${ifn}:${ip}`, { neigh: mac, family: v6 ? "IPv6" : "IPv4" });
    delRow(st, "APPL_DB", `NEIGH_RESOLVE_TABLE:${ifn}:${ip}`);
  });
  const ok = asicProgram(
    ctx,
    "appl_db",
    "NeighOrch",
    [
      { op: "create", type: "NEIGHBOR_ENTRY", id: neighKey(ip, ifn), attrs: { SAI_NEIGHBOR_ENTRY_ATTR_DST_MAC_ADDRESS: mac.toUpperCase() }, sdk: "neighbor" },
      { op: "create", type: "NEXT_HOP", id: nhOid(ip), attrs: { SAI_NEXT_HOP_ATTR_TYPE: "SAI_NEXT_HOP_TYPE_IP", SAI_NEXT_HOP_ATTR_IP: ip, SAI_NEXT_HOP_ATTR_ROUTER_INTERFACE_ID: rifOid(ifn) }, sdk: "nexthop" },
    ],
    `NEIGH_TABLE:${ifn}:${ip}`,
  );
  if (!ok) return;
  for (const r of st.pendingRoutes.filter((p) => p.nexthop === ip)) {
    rec.step({ kind: "control", title: `RouteOrch retries parked route ${r.prefix}`, detail: `Next hop ${ip} is now owned by NeighOrch.`, nodes: ["orchagent"] }, () => (st.pendingRoutes = st.pendingRoutes.filter((p) => p !== r)));
    routeOrchInstall(ctx, r.prefix, r.nexthop, r.ifname);
  }
}

/* ============================================================= counters */

const queueOid = (port: string, q: number) => oid(0x15, (portIndex(port) + 1) * 16 + q);

/** syncd flex-counter poll: ASIC counters → COUNTERS_DB (and the simulated HW queue table). */
export function pollCounters(ctx: Ctx): void {
  const { st } = ctx;
  ctx.rec.step(
    { kind: "db", title: "Flex counter poll → COUNTERS_DB", detail: "syncd's flex-counter thread periodically calls SAI get_stats over PCIe and writes COUNTERS_DB. `show interface counters` reads from here.", nodes: ["asic", "pcie", "sdk", "sai", "syncd", "counters_db"] },
    () => {
      const c = st.counters;
      for (const [p, pc] of Object.entries(c.ports)) {
        if (!pc.rxPkts && !pc.txPkts && !pc.rxDrops && !pc.txDrops && !getRow(st, "COUNTERS_DB", `COUNTERS:${portOid(p)}`)) continue;
        setRow(st, "COUNTERS_DB", `COUNTERS:${portOid(p)}`, {
          SAI_PORT_STAT_IF_IN_UCAST_PKTS: String(pc.rxPkts),
          SAI_PORT_STAT_IF_OUT_UCAST_PKTS: String(pc.txPkts),
          SAI_PORT_STAT_IF_IN_OCTETS: String(pc.rxBytes),
          SAI_PORT_STAT_IF_OUT_OCTETS: String(pc.txBytes),
          SAI_PORT_STAT_IF_IN_DISCARDS: String(pc.rxDrops),
          SAI_PORT_STAT_IF_OUT_DISCARDS: String(pc.txDrops),
        });
      }
      for (const [k, q] of Object.entries(c.queues)) {
        const [p, n] = k.split("|");
        setRow(st, "COUNTERS_DB", `COUNTERS:${queueOid(p, Number(n))}`, { SAI_QUEUE_STAT_PACKETS: String(q.pkts), SAI_QUEUE_STAT_DROPPED_PACKETS: String(q.drops) });
        setRow(st, "HW_QOS", `${p}|UC${n}`, { tc: n, pkts: String(q.pkts), drops: String(q.drops), sched: Number(n) >= 5 ? "strict" : "dwrr w=1" });
      }
      for (const [k, q] of Object.entries(c.cpu)) setRow(st, "HW_QOS", `CPU|${k}`, { pkts: String(q.pkts), drops: String(q.drops), sched: "CoPP policer" });
      for (const [k, n] of Object.entries(c.acl)) setRow(st, "COUNTERS_DB", `ACL_COUNTERS:${k}`, { Packets: String(n) });
    },
  );
}
