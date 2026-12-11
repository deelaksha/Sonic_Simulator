/**
 * Simulation state + the ONLY write path into it.
 *
 * Every table write goes through setRow / delRow, which (a) replaces rows rather
 * than mutating them, so snapshots can share unchanged rows, and (b) records the
 * diff the UI highlights for the current step.
 */
import { CABLED, PORT_NAMES } from "./catalog";
import { Counters, DB_NAMES, DbDiff, DbName, Dbs, FlowKind, FrameInfo, Observation, ObsPoint, PortCounters, Row, Snapshot, Step } from "./types";

const MAX_OBS = 400;

export interface SimState {
  dbs: Dbs;
  counters: Counters;
  routerMac: string;
  powered: boolean;
  /** recent packet observations (CPU netdev, ASIC ingress/egress, SPAN) — the capture ring */
  observations: Observation[];
  obsSeq: number;
  /** packet / trace being processed right now (stamped onto observations) */
  trace: { packetId: string; traceId: string };
  /** RouteOrch m_toSync: routes waiting for their next-hop neighbour */
  pendingRoutes: { prefix: string; nexthop: string; ifname: string }[];
  /** offered load per egress port / queue (Gbps) inside the current traffic window */
  qosWindow: Record<string, Record<number, number>>;
  packetSeq: number;
  touched: DbDiff[];
  dirty: Set<DbName>;
}

export const ROUTER_MAC = "0c:42:a1:5e:00:01";

const emptyPortCounters = (): PortCounters => ({ rxPkts: 0, txPkts: 0, rxBytes: 0, txBytes: 0, rxDrops: 0, txDrops: 0 });

export function emptyCounters(): Counters {
  return {
    ports: Object.fromEntries(PORT_NAMES.map((p) => [p, emptyPortCounters()])),
    queues: {},
    cpu: {},
    acl: {},
    sflowSamples: 0,
    sflowDatagrams: 0,
    sampleSeq: {},
  };
}

export function emptyDbs(): Dbs {
  return Object.fromEntries(DB_NAMES.map((n) => [n, {}])) as unknown as Dbs;
}

export function newState(): SimState {
  return {
    dbs: emptyDbs(),
    counters: emptyCounters(),
    routerMac: ROUTER_MAC,
    powered: false,
    observations: [],
    obsSeq: 0,
    trace: { packetId: "", traceId: "" },
    pendingRoutes: [],
    qosWindow: {},
    packetSeq: 0,
    touched: [],
    dirty: new Set(),
  };
}

/** Record a packet at an observation point. Purely passive: observing never creates traffic. */
export function observe(st: SimState, point: ObsPoint, dir: "rx" | "tx", iface: string, frame: FrameInfo, count = 1, vid?: number): void {
  st.observations.push({ seq: ++st.obsSeq, ts: Date.now(), packetId: st.trace.packetId, traceId: st.trace.traceId, point, dir, iface, vid, count, frame });
  if (st.observations.length > MAX_OBS) st.observations.splice(0, st.observations.length - MAX_OBS);
}

const sameRow = (a: Row | undefined, b: Row) => !!a && Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((k) => a[k] === b[k]);

/** HSET (merge) — or full replace with `replace`. */
export function setRow(st: SimState, db: DbName, key: string, fields: Row, replace = false): void {
  const old = st.dbs[db][key];
  const next = replace || !old ? { ...fields } : { ...old, ...fields };
  if (sameRow(old, next)) return;
  st.dbs[db][key] = next;
  st.touched.push({ db, key, op: old ? "mod" : "add" });
  st.dirty.add(db);
}

export function delRow(st: SimState, db: DbName, key: string): void {
  if (!(key in st.dbs[db])) return;
  delete st.dbs[db][key];
  st.touched.push({ db, key, op: "del" });
  st.dirty.add(db);
}

export const getRow = (st: SimState, db: DbName, key: string): Row | undefined => st.dbs[db][key];
export const keysOf = (st: SimState, db: DbName, prefix = "") => Object.keys(st.dbs[db]).filter((k) => k.startsWith(prefix));

/* ------------------------------------------------------------------ journal */

export interface StepSpec {
  kind: FlowKind;
  title: string;
  detail: string;
  nodes: string[];
  extra?: string[];
  asic?: string[];
  code?: string;
  fault?: Step["fault"];
}

export interface Journal {
  st: SimState;
  last: Snapshot | null;
  nextId: number;
  /** false on the server: steps carry diffs (+ row values) instead of full snapshots */
  snapshots?: boolean;
  /** JSON of the counters at the last emitted step (to attach counters only when they change) */
  lastCounters?: string;
}

/** Records steps; `muted` applies mutations without producing steps (setup / initial boot). */
export class Recorder {
  steps: Step[] = [];
  muted = false;
  /** called once, just before the first recorded (non-muted) step mutates state */
  onFirst?: () => void;
  constructor(
    private j: Journal,
    public group: string,
    public trace: { traceId?: string; packetId?: string } = {},
  ) {}

  step(spec: StepSpec, mutate?: () => void): void {
    const st = this.j.st;
    if (!this.muted && this.onFirst) {
      const f = this.onFirst;
      this.onFirst = undefined;
      f();
    }
    mutate?.();
    if (this.muted) {
      st.touched = [];
      return;
    }
    const seen = new Map<string, DbDiff>();
    for (const d of st.touched) {
      const k = `${d.db}\u0000${d.key}`;
      const prev = seen.get(k);
      // add then del inside one step = nothing to show; add then mod = add
      if (prev?.op === "add" && d.op === "del") seen.delete(k);
      else if (prev?.op === "add") continue;
      else seen.set(k, { db: d.db, key: d.key, op: d.op });
    }
    const diffs = [...seen.values()].map((d) => ({ ...d, row: st.dbs[d.db][d.key] ?? null }));
    const cj = JSON.stringify(st.counters);
    const counters = cj !== this.j.lastCounters ? (JSON.parse(cj) as Counters) : undefined;
    this.j.lastCounters = cj;
    let snapshot: Snapshot | undefined;
    if (this.j.snapshots !== false) {
      const prev = this.j.last;
      const dbs = {} as Dbs;
      for (const n of DB_NAMES) dbs[n] = !prev || st.dirty.has(n) ? { ...st.dbs[n] } : prev.dbs[n];
      snapshot = { dbs, counters: counters ?? structuredClone(st.counters) };
      this.j.last = snapshot;
    }
    st.dirty.clear();
    st.touched = [];
    this.steps.push({ id: this.j.nextId++, group: this.group, ...this.trace, ...spec, diffs, snapshot, counters });
  }
}

/* --------------------------------------------------------------------- OIDs */

/** SAI object-type numbers (saitypes.h order); OIDs are deterministic, not real RIDs. */
export const OT = {
  PORT: 0x1,
  LAG: 0x2,
  VIRTUAL_ROUTER: 0x3,
  NEXT_HOP: 0x4,
  ROUTER_INTERFACE: 0x6,
  ACL_TABLE: 0x7,
  ACL_ENTRY: 0x8,
  ACL_COUNTER: 0x9,
  HOSTIF: 0xd,
  HOSTIF_TRAP_GROUP: 0x11,
  HOSTIF_TRAP: 0x12,
  SAMPLEPACKET: 0x14,
  LAG_MEMBER: 0x1b,
  SWITCH: 0x21,
  VLAN: 0x26,
  VLAN_MEMBER: 0x27,
  TUNNEL_MAP: 0x29,
  TUNNEL: 0x2a,
  TUNNEL_TERM_TABLE_ENTRY: 0x2b,
  BRIDGE_PORT: 0x3a,
  TUNNEL_MAP_ENTRY: 0x3b,
  ISOLATION_GROUP: 0x5c,
  MIRROR_SESSION: 0x1e,
} as const;

export const oid = (type: number, n: number) => `oid:0x${type.toString(16)}${n.toString(16).padStart(12, "0")}`;
export const oidNum = (o: string) => parseInt(o.slice(-12), 16);
export const SWITCH_OID = oid(OT.SWITCH, 0);
export const CPU_PORT_OID = oid(OT.PORT, 0);
export const VR_OID = oid(OT.VIRTUAL_ROUTER, 1);

const num = (name: string) => Number(/(\d+)$/.exec(name)?.[1] ?? 0);
export const isLag = (n: string) => n.startsWith("PortChannel");
export const portIndex = (name: string) => num(name) / 4;

export const portOid = (name: string) => (isLag(name) ? oid(OT.LAG, num(name)) : oid(OT.PORT, portIndex(name) + 1));
export const bridgePortOid = (name: string) => oid(OT.BRIDGE_PORT, isLag(name) ? 0x10000 + num(name) : portIndex(name) + 1);
export function bridgePortName(o: string): string {
  const n = oidNum(o);
  return n >= 0x10000 ? `PortChannel${n - 0x10000}` : `Ethernet${(n - 1) * 4}`;
}
export function portNameFromOid(o: string): string {
  const n = oidNum(o);
  return o.startsWith(`oid:0x${OT.LAG.toString(16)}0`) ? `PortChannel${n}` : `Ethernet${(n - 1) * 4}`;
}
export const vlanOid = (vid: number) => oid(OT.VLAN, vid);
export const rifOid = (name: string) =>
  oid(OT.ROUTER_INTERFACE, name.startsWith("Vlan") ? num(name) : isLag(name) ? 0x2000 + num(name) : 0x1000 + portIndex(name));
export function rifName(o: string): string {
  const n = oidNum(o);
  if (n >= 0x2000) return `PortChannel${n - 0x2000}`;
  if (n >= 0x1000) return `Ethernet${(n - 0x1000) * 4}`;
  return `Vlan${n}`;
}
export const asicKey = (type: string, id: string) => `ASIC_STATE:SAI_OBJECT_TYPE_${type}:${id}`;

/* -------------------------------------------------------------- addressing */

export function ip4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return null;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

export function ip6(s: string): bigint | null {
  if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => g.length > 4)) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || "0", 16)), 0n);
}

export const isV6 = (s: string) => s.includes(":");

/** RFC 5952 text form (longest zero run → "::"). */
export function fmt6(n: bigint): string {
  const g = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(112 - 16 * i)) & 0xffffn));
  let bs = -1;
  let bl = 1;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bl) [bs, bl] = [i, j - i];
    i = j;
  }
  const h = (a: number[]) => a.map((x) => x.toString(16)).join(":");
  return bs < 0 ? h(g) : `${h(g.slice(0, bs))}::${h(g.slice(bs + bl))}`;
}

/** Parse "a.b.c.d/m" or "x::y/m". */
export function parsePrefix(p: string): { ip: string; len: number; v6: boolean } | null {
  const [ip, l] = p.split("/");
  const len = Number(l);
  const v6 = isV6(ip);
  if (l === undefined || !Number.isInteger(len)) return null;
  if (v6 ? ip6(ip) === null || len < 0 || len > 128 : ip4(ip) === null || len < 0 || len > 32) return null;
  return { ip, len, v6 };
}

export function inPrefix(addr: string, prefix: string): boolean {
  const p = parsePrefix(prefix);
  if (!p || p.v6 !== isV6(addr)) return false;
  if (p.v6) {
    const a = ip6(addr);
    const b = ip6(p.ip);
    if (a === null || b === null) return false;
    const mask = p.len === 0 ? 0n : ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - p.len)) - 1n);
    return (a & mask) === (b & mask);
  }
  const a = ip4(addr);
  const b = ip4(p.ip);
  if (a === null || b === null) return false;
  const mask = p.len === 0 ? 0 : (0xffffffff << (32 - p.len)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** Network prefix of an interface address: 192.168.10.1/24 → 192.168.10.0/24. */
export function networkOf(addrWithLen: string): string {
  const p = parsePrefix(addrWithLen)!;
  if (p.v6) {
    const a = ip6(p.ip)!;
    const mask = p.len === 0 ? 0n : ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - p.len)) - 1n);
    return `${fmt6(a & mask)}/${p.len}`;
  }
  const a = ip4(p.ip)!;
  const mask = p.len === 0 ? 0 : (0xffffffff << (32 - p.len)) >>> 0;
  const n = (a & mask) >>> 0;
  return `${[24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".")}/${p.len}`;
}

export const normMac = (m: string) => m.trim().toLowerCase();
export const isMac = (m: string) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(normMac(m));
export const isBroadcast = (m: string) => normMac(m) === "ff:ff:ff:ff:ff:ff";
export const isMulticastMac = (m: string) => (parseInt(normMac(m).slice(0, 2), 16) & 1) === 1;
export const isLinkLocalMac = (m: string) => normMac(m).startsWith("01:80:c2:00:00:0");

export const cabled = (port: string) => CABLED.has(port);
