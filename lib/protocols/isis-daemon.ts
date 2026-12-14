/**
 * IS-IS daemon (FRR isisd 10.3, ISO/IEC 10589, RFC 1195/5305/5303): a
 * ControlDaemon for routers and SONiC switches. Every PDU is a real LLC frame
 * (isis-wire.ts) that crosses the simulated network; state is serializable and
 * lives in device.config.features["isisd"], configuration in features.isis.
 *
 *   Hellos       isis_pdu.c send_hello / process_hello: padded to the MTU, so a
 *                smaller MTU on the far end keeps the adjacency down.
 *   LAN adj      process_lan_hello: Initializing until the neighbour lists our MAC.
 *   P2P adj      process_p2p_hello + three-way TLV 240 (isis_adjacency.c).
 *   DIS          isis_dr.c: highest priority, then highest MAC; pseudonode LSP
 *                and periodic CSNPs by the DIS.
 *   LSDB         isis_lsp.c, process_lsp / process_snp: sequence numbers, ageing,
 *                purges, SRM/SSN flags, CSNP/PSNP synchronisation, retransmission.
 *   SPF          isis_spf.c: per level, ECMP, wide and narrow metrics, default
 *                route towards an attached L1L2 router; L1 preferred over L2
 *                (isis_route.c). Routes: type "isis", distance 115.
 *
 * Like FRR 10.3, L1 routes are not re-advertised into L2 (no leaking in
 * isis_lsp.c lsp_build). Simplifications: no timer jitter, LSP lifetime and
 * refresh are fixed at 1200 s / 900 s, SPF also runs on an adjacency change
 * with the new adjacency state, IPv4 only, one instance in the default VRF.
 */
import { registerDaemon } from "../control/daemon";
import { transmitL2 } from "../control/packet";
import { logEvent } from "../control/syslog";
import { Device, findInterface } from "../models/device";
import { NetInterface } from "../models/interface";
import { Frame } from "../models/packet";
import { mtuOf } from "../models/mtu";
import { networkAddress, sameSubnet } from "../models/ip";
import { Route, carryInstallTime, isSelectedRoute } from "../models/route";
import { DEFAULT_VRF } from "../models/vrf";
import { SimContext } from "../engine/context";
import { IsisConfig, IsisInstance, CircuitSpec, LEVELS, Level, LevelMask, LSP_GEN_DEFAULT, METRIC_DEFAULT, PerLevel, PRIORITY_DEFAULT, isisCircuits, isisConfig, liveIsisConfig, parseNet } from "./isis-config";
import * as w from "./isis-wire";
import { ospfRouterId } from "./ospf-config";
import { featureEnabled } from "./cpu-features";

export const ISISD_KEY = "isisd";
const LSP_MTU = 1497; // area lsp-mtu default
const MAX_AGE = 1200;
const REFRESH_MS = 900_000;
const ZERO_AGE = 60;
const RXMT_MS = 5000;
const SPF_MIN_MS = 1000;
const OVERTAKE_MS = 100;
const TRIGGERED_IIH_MS = 50;
const MAX_NARROW_LINK = 63;
const MAX_NARROW_PATH = 1023;
const MAX_WIDE_PATH = 0xfe000000;
const NO_NODE = "0".repeat(14);

/** "Unknown": just created, as the first log line of FRR says. */
export type AdjState = "Up" | "Initializing" | "Down" | "Unknown";

export interface IsisAdj {
  sysid: string;
  snpa: string;
  /** Level the adjacency is used for (1, 2, or 3 on a point-to-point circuit). */
  level: LevelMask;
  /** circuit_t: the neighbour's circuit type (LAN), the calculated type (P2P). */
  circuitT: LevelMask;
  state: AdjState;
  hold: number;
  lastMs: number;
  flaps: number;
  lastFlapMs: number;
  priority: number;
  lanId: string;
  areas: string[];
  ips: string[];
  /** RFC 5303 state we advertise for this neighbour: 0 up, 1 initializing, 2 down. */
  threeWay: number;
  extId?: number;
  dis?: boolean;
  disFlaps: number;
  disMs: number;
}

/** Per-level state of a broadcast circuit. */
export interface IsisDr {
  isDis: boolean;
  /** Node id of the DIS (pseudonode), NO_NODE while unknown. */
  desig: string;
  runDue?: number;
  elect?: boolean;
  /** Last generation and content of our pseudonode LSP. */
  genMs?: number;
  sig?: string;
}

export interface IsisCircuit {
  name: string;
  ifId: string;
  mac: string;
  /** LAN circuit id (one octet); 0 on point-to-point, loopback and passive circuits. */
  id: number;
  /** RFC 5303 extended local circuit id. */
  idx: number;
  type: CircuitSpec["type"];
  level: LevelMask;
  passive: boolean;
  ips: { address: string; prefix: number }[];
  metric: PerLevel;
  hello: PerLevel;
  mult: PerLevel;
  priority: PerLevel;
  csnp: PerLevel;
  psnp: PerLevel;
  padding?: "adjacency" | "none";
  noThreeWay?: boolean;
  password?: w.Auth;
  psig: string;
  /** Next hello per level (a P2P circuit uses the first one). */
  helloDue: (number | null)[];
  csnpDue: (number | null)[];
  psnpDue: (number | null)[];
  dr: [IsisDr, IsisDr];
  adjs: IsisAdj[];
  /** SRM flags: "level/lspid" → when to (re)send. */
  srm: Record<string, { due: number; sent?: boolean }>;
  /** SSN flags: "level/lspid". */
  ssn: Record<string, true>;
  /** Why the last hello was refused (shown as an event when it changes). */
  refused?: string;
}

export interface IsisLsp {
  pdu: number[];
  /** Remaining lifetime was `life` at `atMs`. */
  life: number;
  atMs: number;
  own?: boolean;
  /** When the lifetime reached zero, and for how long the header is kept. */
  zeroMs?: number;
  zeroAge?: number;
}

export interface IsisVertex {
  type: number;
  /** Node id, or "a.b.c.d/len". */
  id: string;
  dist: number;
  depth: number;
  adjs: { sysid: string; ifId: string; ifName: string; nh?: string }[];
  parents: { id: string; type: number }[];
}

interface LevelRt {
  lspdb: Record<string, IsisLsp>;
  /** Last generation of our LSP, and its content. */
  genMs?: number;
  sig?: string;
  generated: number;
  purged: number;
  spfDirty?: boolean;
  spfMs?: number;
  spfUs: number;
  spfRuns: number;
  paths: IsisVertex[];
}

export interface IsisRt {
  sig: string;
  tag: string;
  sysid: string;
  areas: string[];
  isType: LevelMask;
  metricStyle: "wide" | "narrow" | "transition";
  auth: [IsisInstance["areaPassword"] | null, IsisInstance["domainPassword"] | null];
  logAdj?: boolean;
  startedMs: number;
  circuits: IsisCircuit[];
  level: [LevelRt, LevelRt];
  /** Dynamic hostnames learned from LSPs (RFC 5301). */
  hosts: Record<string, string>;
  tx: Record<string, number>;
  rx: Record<string, number>;
  drop: Record<string, number>;
  rxmt: number;
  /** When our LSPs must next be rebuilt (generationDue), kept so that an idle router costs nothing. */
  genDue: number;
}

export const isisRuntime = (d: Device) => d.config.features?.[ISISD_KEY] as IsisRt | undefined;
export const isisHostname = (d: Device) => d.config.hostname || d.name;
export const isisName = (d: Device, rt: IsisRt, sysid: string) => (sysid.slice(0, 12) === rt.sysid ? isisHostname(d) : (rt.hosts[sysid.slice(0, 12)] ?? w.idText(sysid.slice(0, 12))));

export function lspLife(l: IsisLsp, now: number): number {
  return Math.max(0, l.life - Math.floor((now - l.atMs) / 1000));
}

const key = (level: Level, id: string) => `${level}/${id}`;
const isPseudo = (nodeId: string) => nodeId.slice(12, 14) !== "00";
const upAdjs = (c: IsisCircuit, level: Level) => c.adjs.filter((a) => a.state === "Up" && a.level & level);
const hex = (n: number, len: number) => n.toString(16).padStart(len, "0");

/** Per-call processing context of one device. */
interface D {
  ctx: SimContext;
  device: Device;
  cfg?: IsisConfig & { instance: IsisInstance };
  rt: IsisRt;
  now: number;
}

// --- transmission ---------------------------------------------------------------
// Frames are queued while a device is processed and sent once its state is
// consistent (a neighbour may answer inside ctx.transmit).

const outbox: { ctx: SimContext; device: Device; ifId: string; dst: string; pdu: number[] }[] = [];
let flushing = false;

function flush(): void {
  if (flushing) return;
  flushing = true;
  try {
    while (outbox.length) {
      const o = outbox.shift()!;
      const iface = findInterface(o.device, o.ifId);
      if (!iface) continue;
      const { payload, typeCode } = w.llcPayload(o.pdu);
      transmitL2(o.ctx, o.device, iface, o.dst, typeCode, payload, `IS-IS ${w.pduText(o.pdu[4])}`);
    }
  } finally {
    outbox.length = 0;
    flushing = false;
  }
}

function send(d: D, c: IsisCircuit, level: Level, pdu: number[]): void {
  d.rt.tx[pdu[4]] = (d.rt.tx[pdu[4]] ?? 0) + 1;
  outbox.push({ ctx: d.ctx, device: d.device, ifId: c.ifId, dst: c.type === "p2p" ? w.ALL_ISS : level === 1 ? w.ALL_L1_ISS : w.ALL_L2_ISS, pdu });
}

const pduSize = (d: D, c: IsisCircuit) => {
  const iface = findInterface(d.device, c.ifId);
  return iface ? mtuOf(d.device, iface) - 3 : 0; // ISO_MTU: the LLC header counts
};

function sendHello(d: D, c: IsisCircuit, level: Level): void {
  const i = level - 1;
  const lan = c.type === "lan";
  const adj = c.adjs[0];
  const tlvs = [
    ...w.tlvAuth(c.password),
    w.tlvProtocols(),
    ...w.tlvAreas(d.rt.areas),
    ...(lan || c.noThreeWay ? [] : [w.tlvThreeWay(adj ? { state: adj.threeWay, localId: c.idx, nbr: adj.sysid, nbrId: adj.extId } : { state: 2, localId: c.idx })]),
    ...(lan ? w.tlvLanNbrs(c.adjs.filter((a) => a.level === level).map((a) => w.macHex(a.snpa))) : []),
    ...w.tlvIpAddrs(c.ips.map((a) => a.address)),
  ];
  const pad = !c.padding || (c.padding === "adjacency" && !c.adjs.some((a) => a.state === "Up"));
  const head = { type: lan ? (level === 1 ? w.PDU.L1_IIH : w.PDU.L2_IIH) : w.PDU.P2P_IIH, circuitType: c.level, sysid: d.rt.sysid, hold: Math.min(0xffff, c.hello[i] * c.mult[i]), priority: c.priority[i], lanId: c.dr[i].desig };
  send(d, c, level, w.buildHello(head, tlvs, pad ? pduSize(d, c) : undefined, c.password));
}

const helloSoon = (d: D, c: IsisCircuit, level: LevelMask) => {
  for (const l of LEVELS) {
    const i = c.type === "p2p" ? 0 : l - 1;
    const due = c.helloDue[i];
    if (level & l && due !== null) c.helloDue[i] = Math.min(due, d.now + TRIGGERED_IIH_MS);
  }
};

const snpAuth = (d: D, level: Level) => (d.rt.auth[level - 1]?.snp ? d.rt.auth[level - 1]! : undefined);

function entryOf(d: D, l: IsisLsp): w.LspEntry {
  const h = w.parseLsp(l.pdu);
  return { id: h.id, seq: h.seq, checksum: h.checksum, life: lspLife(l, d.now) };
}

/** LSP entries that fit one SNP: 15 per TLV (get_max_lsp_count). */
const snpCapacity = (d: D, c: IsisCircuit) => Math.max(1, Math.floor((Math.min(LSP_MTU, pduSize(d, c)) - 60) / 242) * 15);

function sendCsnp(d: D, c: IsisCircuit, level: Level): void {
  const all = Object.keys(d.rt.level[level - 1].lspdb).sort().map((id) => entryOf(d, d.rt.level[level - 1].lspdb[id]));
  if (!all.length) return;
  const n = snpCapacity(d, c);
  for (let i = 0, start = "0".repeat(16); i < all.length; i += n) {
    const part = all.slice(i, i + n);
    const last = i + n >= all.length;
    const end = last ? "f".repeat(16) : part[part.length - 1].id;
    send(d, c, level, w.buildSnp({ type: level === 1 ? w.PDU.L1_CSNP : w.PDU.L2_CSNP, sysid: d.rt.sysid, start, end }, part, snpAuth(d, level)));
    start = (BigInt(`0x${end}`) + BigInt(1)).toString(16).padStart(16, "0");
  }
}

function sendPsnp(d: D, c: IsisCircuit, level: Level): void {
  if (c.type === "lan" && c.dr[level - 1].isDis) return;
  const ids = Object.keys(c.ssn).filter((k) => k.startsWith(`${level}/`));
  const db = d.rt.level[level - 1].lspdb;
  const entries = ids.filter((k) => db[k.slice(2)]).map((k) => entryOf(d, db[k.slice(2)]));
  const n = snpCapacity(d, c);
  for (let i = 0; i < entries.length; i += n) send(d, c, level, w.buildSnp({ type: level === 1 ? w.PDU.L1_PSNP : w.PDU.L2_PSNP, sysid: d.rt.sysid }, entries.slice(i, i + n), snpAuth(d, level)));
  for (const k of ids) delete c.ssn[k];
}

// --- flooding flags ---------------------------------------------------------------

function setSrm(d: D, c: IsisCircuit, level: Level, id: string): void {
  if (c.level & level && !c.passive && upAdjs(c, level).length) c.srm[key(level, id)] = { due: d.now };
}
function setSsn(d: D, c: IsisCircuit, level: Level, id: string): void {
  c.ssn[key(level, id)] = true;
  c.psnpDue[level - 1] ??= d.now + c.psnp[level - 1] * 1000;
}
/** lsp_flood: to every circuit but the one it came in on. */
function flood(d: D, level: Level, id: string, except?: IsisCircuit): void {
  for (const c of d.rt.circuits) {
    if (c === except) delete c.srm[key(level, id)];
    else setSrm(d, c, level, id);
  }
  d.rt.level[level - 1].spfDirty = true;
}

// --- LSP database -------------------------------------------------------------------

function store(d: D, level: Level, pdu: number[], own = false): void {
  const h = w.parseLsp(pdu);
  d.rt.level[level - 1].lspdb[h.id] = { pdu, life: h.life, atMs: d.now, ...(own ? { own } : {}), ...(h.life === 0 ? { zeroMs: d.now, zeroAge: ZERO_AGE } : {}) };
  const name = h.id.endsWith("0000") && h.life ? w.parseTlvs(pdu, w.LSP_HDR)?.hostname : undefined;
  if (name) d.rt.hosts[h.id.slice(0, 12)] = name;
}

const alive = (d: D, l: IsisLsp | undefined): l is IsisLsp => !!l && lspLife(l, d.now) > 0 && w.parseLsp(l.pdu).seq !== 0;

function purge(d: D, level: Level, id: string): void {
  const lv = d.rt.level[level - 1];
  const l = lv.lspdb[id];
  if (!alive(d, l)) return;
  lv.lspdb[id] = { ...l, pdu: w.purgeOf(l.pdu, d.rt.auth[level - 1] ?? undefined), life: 0, atMs: d.now, zeroMs: d.now, zeroAge: MAX_AGE };
  lv.purged++;
  flood(d, level, id);
}

/** Purge every fragment of a node's LSP (lsp_purge_pseudo). */
const purgeNode = (d: D, level: Level, node: string) => {
  for (const id of Object.keys(d.rt.level[level - 1].lspdb)) if (id.startsWith(node)) purge(d, level, id);
};

/** Split TLVs over LSP fragments of at most `LSP_MTU` bytes; the first two-digit suffix is the fragment number. */
function fragments(tlvs: w.Tlv[], space: number): w.Tlv[][] {
  const out: w.Tlv[][] = [[]];
  let used = 0;
  for (const t of tlvs) {
    const n = 2 + t.v.length;
    if (used + n > space) {
      out.push([]);
      used = 0;
    }
    out[out.length - 1].push(t);
    used += n;
  }
  return out;
}

/** Build, store and flood an LSP set of ours; fragments that are no longer needed are purged. */
function originate(d: D, level: Level, node: string, bits: number, tlvs: w.Tlv[]): void {
  const auth = d.rt.auth[level - 1] ?? undefined;
  const authTlv = w.tlvAuth(auth);
  const frags = fragments(tlvs, LSP_MTU - w.LSP_HDR - authTlv.reduce((n, t) => n + 2 + t.v.length, 0));
  const db = d.rt.level[level - 1].lspdb;
  frags.forEach((f, i) => {
    const id = node + hex(i, 2);
    const seq = (db[id] ? w.parseLsp(db[id].pdu).seq : 0) + 1;
    store(d, level, w.buildLsp({ level, life: MAX_AGE, id, seq, bits }, [...authTlv, ...f], auth), true);
    flood(d, level, id);
  });
  for (const id of Object.keys(db)) if (id.startsWith(node) && parseInt(id.slice(14), 16) >= frags.length) purge(d, level, id);
}

const narrowOn = (rt: IsisRt) => rt.metricStyle !== "wide";
const wideOn = (rt: IsisRt) => rt.metricStyle !== "narrow";
const linkMetric = (rt: IsisRt, c: IsisCircuit, level: Level) => (narrowOn(rt) ? Math.min(MAX_NARROW_LINK, c.metric[level - 1]) : c.metric[level - 1]);

/** Routes of other sources this router redistributes into a level (isis_redist.c). */
function externals(d: D, level: Level): w.IpReach[] {
  const { instance } = d.cfg!;
  const rib = d.device.routingTable.filter((r) => (r.vrf ?? DEFAULT_VRF) === DEFAULT_VRF && r.type !== "isis" && isSelectedRoute(d.device.routingTable, r));
  const out = new Map<string, w.IpReach>();
  for (const red of instance.redistribute ?? []) {
    if (red.level !== level) continue;
    for (const r of rib) if (r.type === red.protocol && r.prefix > 0) out.set(`${r.destination}/${r.prefix}`, { dest: r.destination, prefix: r.prefix, metric: red.metric ?? 0 });
  }
  const def = (instance.defaultInfo ?? []).find((o) => o.level === level);
  if (def && (def.always || rib.some((r) => r.prefix === 0))) out.set("0.0.0.0/0", { dest: "0.0.0.0", prefix: 0, metric: def.metric ?? 0 });
  return [...out.values()].map((r) => ({ ...r, metric: narrowOn(d.rt) ? Math.min(MAX_NARROW_LINK, r.metric) : r.metric }));
}

/** lsp_build: what our own LSP of a level says now. */
function ownLsp(d: D, level: Level): { bits: number; tlvs: w.Tlv[] } {
  const { rt } = d;
  const is: w.IsReach[] = [];
  const ip: w.IpReach[] = [];
  for (const c of rt.circuits) {
    const metric = linkMetric(rt, c, level);
    for (const a of c.ips) ip.push({ dest: networkAddress(a.address, a.prefix), prefix: a.prefix, metric });
    if (c.type === "lan" && c.level & level && isPseudo(c.dr[level - 1].desig)) is.push({ id: c.dr[level - 1].desig, metric });
    if (c.type === "p2p") for (const a of upAdjs(c, level)) is.push({ id: `${a.sysid}00`, metric });
  }
  ip.push(...externals(d, level));
  const rid = ospfRouterId(d.device, { networks: [], areas: [] });
  const id = rid !== "0.0.0.0";
  const att = rt.isType === 3 && level === 1 && rt.circuits.some((c) => upAdjs(c, 2).length) ? w.LSP_ATT : 0;
  return {
    bits: (rt.isType === 1 ? 1 : 3) | att | (d.cfg!.instance.overload ? w.LSP_OL : 0),
    tlvs: [
      ...(rt.circuits.length ? [w.tlvProtocols()] : []),
      ...w.tlvAreas(rt.areas),
      w.tlvHostname(isisHostname(d.device)),
      ...(id ? [w.tlvRouterCap(rid)] : []),
      ...(id && wideOn(rt) ? [w.tlvTeRouterId(rid)] : []),
      ...(narrowOn(rt) ? w.tlvIsReach(is) : []),
      ...(wideOn(rt) ? w.tlvExtIs(is) : []),
      ...(narrowOn(rt) ? w.tlvIpInt(ip) : []),
      ...(id ? w.tlvIpAddrs([rid]) : []),
      ...(wideOn(rt) ? w.tlvExtIp(ip) : []),
    ],
  };
}

/** Our pseudonode: this router and every adjacency that is Up, at metric 0 (lsp_build_pseudo). */
function pseudoLsp(d: D, c: IsisCircuit, level: Level): w.Tlv[] {
  const is = [{ id: `${d.rt.sysid}00`, metric: 0 }, ...upAdjs(c, level).map((a) => ({ id: `${a.sysid}00`, metric: 0 }))];
  return [...(narrowOn(d.rt) ? w.tlvIsReach(is) : []), ...(wideOn(d.rt) ? w.tlvExtIs(is) : [])];
}

const genInterval = (d: D, level: Level) => (d.cfg?.instance.lspGen?.[level - 1] ?? LSP_GEN_DEFAULT) * 1000;

/** (Re)generate our LSPs whose content changed, at most once per lsp-gen-interval, and refresh them every 900 s. */
function generate(d: D): void {
  for (const level of LEVELS) {
    if (!(d.rt.isType & level)) continue;
    const lv = d.rt.level[level - 1];
    const may = (last: number | undefined, sig: string, old: string | undefined) => last === undefined || d.now - last >= (sig === old ? REFRESH_MS : genInterval(d, level));
    const own = ownLsp(d, level);
    const sig = JSON.stringify([own, d.rt.auth[level - 1]]);
    if (may(lv.genMs, sig, lv.sig)) {
      originate(d, level, `${d.rt.sysid}00`, own.bits, own.tlvs);
      lv.generated++;
      lv.genMs = d.now;
      lv.sig = sig;
    }
    for (const c of d.rt.circuits) {
      const dr = c.dr[level - 1];
      if (!dr.isDis) continue;
      const tlvs = pseudoLsp(d, c, level);
      const psig = JSON.stringify([tlvs, d.rt.auth[level - 1]]);
      if (!may(dr.genMs, psig, dr.sig)) continue;
      originate(d, level, dr.desig, d.rt.isType === 1 ? 1 : 3, tlvs);
      dr.genMs = d.now;
      dr.sig = psig;
    }
  }
}

/** When the next (re)generation is due. */
function generationDue(d: D): number {
  let due = Infinity;
  for (const level of LEVELS) {
    if (!(d.rt.isType & level)) continue;
    const lv = d.rt.level[level - 1];
    const at = (last: number, changed: boolean) => last + (changed ? genInterval(d, level) : REFRESH_MS);
    due = Math.min(due, at(lv.genMs ?? d.now, JSON.stringify([ownLsp(d, level), d.rt.auth[level - 1]]) !== lv.sig));
    for (const c of d.rt.circuits) if (c.dr[level - 1].isDis) due = Math.min(due, at(c.dr[level - 1].genMs ?? d.now, JSON.stringify([pseudoLsp(d, c, level), d.rt.auth[level - 1]]) !== c.dr[level - 1].sig));
  }
  return due;
}

/** lsp_inc_seqno: someone holds a newer copy of our LSP, so overtake it with the same content. */
function overtake(d: D, level: Level, id: string, seq: number): void {
  const p = [...d.rt.level[level - 1].lspdb[id].pdu];
  const h = w.parseLsp(p);
  const next = Math.max(h.seq, seq) + 1;
  w.fromHex(hex(next, 8)).forEach((b, i) => (p[20 + i] = b));
  // Only the header changes: rebuild it with the TLVs as raw bytes (re-signed and re-summed).
  const tlvs: w.Tlv[] = [];
  for (let o = w.LSP_HDR; o < p.length; o += 2 + p[o + 1]) if (p[o] !== w.TLV.AUTH) tlvs.push({ t: p[o], v: p.slice(o + 2, o + 2 + p[o + 1]) });
  const auth = d.rt.auth[level - 1] ?? undefined;
  store(d, level, w.buildLsp({ level, life: MAX_AGE, id, seq: next, bits: h.bits }, [...w.tlvAuth(auth), ...tlvs], auth), true);
  flood(d, level, id);
  // Two routers with one system ID answer each other without end: one step at a time, not all within one instant.
  for (const c of d.rt.circuits) if (c.srm[key(level, id)]) c.srm[key(level, id)].due = d.now + OVERTAKE_MS;
}

/** Purge an LSP of ours that we no longer originate, learned from a neighbour (lsp_purge_non_exist). */
function purgeForeign(d: D, level: Level, pdu: number[]): void {
  store(d, level, w.purgeOf(pdu, d.rt.auth[level - 1] ?? undefined), true);
  const id = w.parseLsp(pdu).id;
  d.rt.level[level - 1].lspdb[id].zeroAge = MAX_AGE;
  d.rt.level[level - 1].purged++;
  flood(d, level, id);
}

/** Lifetime reached zero: flood once, keep the header for ZeroAgeLifetime, then forget it (lsp_tick). */
function age(d: D): void {
  for (const level of LEVELS) {
    const db = d.rt.level[level - 1].lspdb;
    for (const [id, l] of Object.entries(db)) {
      if (lspLife(l, d.now) > 0) continue;
      if (l.zeroMs === undefined) {
        l.zeroMs = l.atMs + l.life * 1000;
        l.zeroAge = ZERO_AGE;
        if (w.parseLsp(l.pdu).seq) flood(d, level, id);
      } else if (d.now >= l.zeroMs + l.zeroAge! * 1000) delete db[id];
    }
  }
}
const ageDue = (l: IsisLsp) => (l.zeroMs === undefined ? l.atMs + l.life * 1000 : l.zeroMs + l.zeroAge! * 1000);

// --- adjacencies -----------------------------------------------------------------------

function emit(d: D, type: "ISIS_NEIGHBOR" | "ISIS_ROUTE", message: string, c?: IsisCircuit): void {
  d.ctx.emit({ type, deviceId: d.device.id, deviceName: d.device.name, interfaceId: c?.ifId, interfaceName: c?.name, message: `${d.device.name}: ${message}`, osiLayers: [3] });
}

const levelText = (m: number) => (m === 1 ? "level-1" : m === 2 ? "level-2" : "level-1-2");

function setAdj(d: D, c: IsisCircuit, a: IsisAdj, state: AdjState, reason?: string): void {
  const old = a.state;
  if (old === state) return;
  a.state = state;
  const name = isisName(d.device, d.rt, a.sysid);
  helloSoon(d, c, a.level);
  if (d.rt.logAdj) logEvent(d.device, d.now, "INFO", "bgp#isisd", `%ADJCHANGE: Adjacency to ${name} (${c.name}) for ${levelText(a.level)} changed from ${old} to ${state}, ${reason ?? "unspecified"}`);
  if (old === "Up" || state === "Up") {
    emit(d, "ISIS_NEIGHBOR", `IS-IS ${levelText(a.level)} adjacency to ${name} on ${c.name}: ${old} → ${state}${reason ? ` (${reason})` : ""}`, c);
    for (const l of LEVELS) if (a.level & l) d.rt.level[l - 1].spfDirty = true;
  }
  if (state === "Up") {
    a.flaps++;
    a.lastFlapMs = d.now;
    if (c.type === "p2p") for (const l of LEVELS) if (a.level & l) c.csnpDue[l - 1] = d.now;
  }
  if (state === "Down") c.adjs = c.adjs.filter((x) => x !== a);
  for (const l of LEVELS) {
    if (upAdjs(c, l).length) continue;
    for (const k of Object.keys(c.srm)) if (k.startsWith(`${l}/`)) delete c.srm[k]; // isis_tx_queue_clean
    if (c.type === "p2p") c.csnpDue[l - 1] = null;
  }
}

function newAdj(d: D, sysid: string, snpa: string, level: LevelMask): IsisAdj {
  return { sysid, snpa, level, circuitT: level, state: "Unknown", hold: 0, lastMs: d.now, flaps: 0, lastFlapMs: d.now, priority: 0, lanId: NO_NODE, areas: [], ips: [], threeWay: 2, disFlaps: 0, disMs: d.now };
}

const NEIGHBOR_STATE = { up: 0, init: 1, down: 2 } as const;

/** isis_adj_process_threeway (RFC 5303 section 3.2); without the TLV the hello itself brings the adjacency up. */
function threeWay(d: D, c: IsisCircuit, a: IsisAdj, t: w.ThreeWay | undefined): void {
  let next: number = NEIGHBOR_STATE.up;
  if (t && !c.noThreeWay) {
    if (t.state === NEIGHBOR_STATE.down) next = NEIGHBOR_STATE.init;
    else if (t.state === NEIGHBOR_STATE.up && a.threeWay === NEIGHBOR_STATE.down) return setAdj(d, c, a, "Down", "Neighbor restarted");
  }
  if (next !== a.threeWay) {
    a.threeWay = next;
    helloSoon(d, c, 3);
  }
  if (next === NEIGHBOR_STATE.up) setAdj(d, c, a, "Up");
  else if (a.state === "Up") setAdj(d, c, a, "Initializing");
}

const OWN_SYSID = "it has our own system ID";

/** process_hello. Returns why the hello was refused, or undefined. */
function rxHello(d: D, c: IsisCircuit, pdu: number[], snpa: string): string | undefined {
  const { rt } = d;
  const h = w.parseHello(pdu);
  const p2p = h.type === w.PDU.P2P_IIH;
  if (p2p !== (c.type === "p2p")) return p2p ? "p2p hello on non p2p circuit" : "lan hello on non broadcast circuit";
  const level: Level = h.type === w.PDU.L1_IIH ? 1 : 2;
  if (!p2p && !(c.level & level)) return "Interface level mismatch";
  if (!p2p && !(h.circuitType & level)) return "LAN Hello with wrong IS-level";
  const t = w.parseTlvs(pdu, w.headerLength(pdu));
  if (!t) return "Failed to unpack TLVs";
  if (!t.areas.length) return "No Area addresses TLV";
  if (!t.protocols) return "No supported protocols TLV";
  if (!w.authOk(pdu, t, c.password)) return "IIH authentication failure";
  if (h.sysid === rt.sysid) return OWN_SYSID;
  const sameArea = t.areas.some((a) => rt.areas.includes(a));
  if (!p2p && level === 1 && !sameArea) return "Area mismatch";
  if (!c.ips.length || !t.ips.length) return "Neither IPv4 not IPv6 considered usable";

  let a: IsisAdj | undefined;
  if (p2p) {
    const tw = t.threeWay;
    if (tw?.nbr && (tw.nbr !== rt.sysid || tw.nbrId !== c.idx)) return "P2P IIH lists another neighbour";
    const common = (c.level & h.circuitType) as LevelMask | 0;
    if (!common) return "Interface level mismatch";
    const used: LevelMask | 0 = sameArea ? common : common === 3 ? 2 : common === 2 ? 2 : 0;
    if (!used) return "Area mismatch";
    a = c.adjs[0];
    if (a && a.sysid !== h.sysid) {
      setAdj(d, c, a, "Down", "adj do not exist");
      return undefined;
    }
    if (!a || a.level !== used) {
      if (!a) c.adjs.push((a = newAdj(d, h.sysid, snpa, used)));
      a.level = a.circuitT = used;
      a.threeWay = NEIGHBOR_STATE.down;
      setAdj(d, c, a, "Initializing");
    }
    a.extId = tw?.localId;
    Object.assign(a, { snpa, hold: h.hold, lastMs: d.now, areas: t.areas, ips: t.ips });
    threeWay(d, c, a, tw);
    return undefined;
  }

  const dr = c.dr[level - 1];
  a = c.adjs.find((x) => x.sysid === h.sysid && x.level === level);
  if (!a) {
    c.adjs.push((a = newAdj(d, h.sysid, snpa, level)));
    setAdj(d, c, a, "Initializing");
  } else if (a.snpa !== snpa) {
    a.snpa = snpa;
    setAdj(d, c, a, "Initializing");
  }
  if (a.dis) dr.desig = h.lanId!;
  Object.assign(a, { circuitT: h.circuitType, hold: h.hold, lastMs: d.now, priority: h.priority, lanId: h.lanId, areas: t.areas, ips: t.ips });
  if (t.lanNbrs.includes(w.macHex(c.mac))) setAdj(d, c, a, "Up", "own SNPA found in LAN Neighbours TLV");
  else setAdj(d, c, a, "Initializing", "own SNPA not found in LAN Neighbours TLV");
  return undefined;
}

// --- designated IS -------------------------------------------------------------------------

function commence(d: D, c: IsisCircuit, level: Level): void {
  const dr = c.dr[level - 1];
  if (isPseudo(dr.desig)) purgeNode(d, level, dr.desig); // the previous DIS's pseudonode
  Object.assign(dr, { isDis: true, desig: d.rt.sysid + hex(c.id, 2), elect: false, runDue: d.now + 2000 * c.hello[level - 1], genMs: undefined, sig: undefined });
  c.csnpDue[level - 1] = d.now + c.csnp[level - 1] * 1000;
}

function resign(d: D, c: IsisCircuit, level: Level): void {
  const dr = c.dr[level - 1];
  purgeNode(d, level, d.rt.sysid + hex(c.id, 2));
  Object.assign(dr, { isDis: false, desig: NO_NODE, elect: false, runDue: d.now + 2000 * c.hello[level - 1] });
  c.csnpDue[level - 1] = null;
}

/** isis_dr_elect, run before each hello once the waiting time is over. */
function elect(d: D, c: IsisCircuit, level: Level): void {
  const dr = c.dr[level - 1];
  const rank = (prio: number, mac: string) => hex(prio, 2) + w.macHex(mac);
  const up = upAdjs(c, level);
  const best = up.reduce<IsisAdj | undefined>((b, a) => (!b || rank(a.priority, a.snpa) > rank(b.priority, b.snpa) ? a : b), undefined);
  const self = !!best && rank(c.priority[level - 1], c.mac) > rank(best.priority, best.snpa);
  for (const a of up) {
    const dis = a === best && !self;
    if (dis !== !!a.dis) {
      a.dis = dis;
      a.disFlaps++;
      a.disMs = d.now;
      if (dis) dr.desig = a.lanId;
    }
  }
  if (self && !dr.isDis) commence(d, c, level);
  else if (!self && dr.isDis) {
    const lanId = best?.lanId;
    resign(d, c, level);
    if (lanId) dr.desig = lanId;
  }
}

// --- LSP, CSNP and PSNP reception --------------------------------------------------------------

/** lsp_compare: is the offered copy newer (1), equal (0) or older (-1) than ours? */
function compare(d: D, l: IsisLsp, seq: number, checksum: number, life: number): number {
  const h = w.parseLsp(l.pdu);
  const mine = lspLife(l, d.now);
  if (h.seq === seq && h.checksum === checksum && mine > 0 === life > 0) return 0;
  return seq > h.seq || (seq === h.seq && ((mine > 0 && life === 0) || (h.checksum !== checksum && mine > 0))) ? 1 : -1;
}

/** process_lsp (ISO 10589 7.3.15.1, 7.3.16). Returns false when the PDU is discarded. */
function rxLsp(d: D, c: IsisCircuit, pdu: number[], snpa: string): boolean {
  const { rt } = d;
  const h = w.parseLsp(pdu);
  const level = h.level;
  if (!w.lspChecksumOk(pdu) || !(c.level & level)) return false;
  const t = w.parseTlvs(pdu, w.LSP_HDR);
  if (!t || !w.authOk(pdu, t, rt.auth[level - 1] ?? undefined)) return false;
  const db = rt.level[level - 1].lspdb;
  const mine: IsisLsp | undefined = db[h.id];
  const p2p = c.type === "p2p";
  if (!mine?.own && !c.adjs.some((a) => a.level & level && (p2p || a.snpa === snpa))) return false;
  const k = key(level, h.id);
  const ack = () => {
    if (p2p) setSsn(d, c, level, h.id);
  };
  const reply = () => {
    setSrm(d, c, level, h.id);
    delete c.ssn[k];
  };
  const cmp = mine ? compare(d, mine, h.seq, h.checksum, h.life) : 1;
  const self = h.id.startsWith(rt.sysid);
  // 7.3.16.2: same sequence number, different contents: treat it as a purge.
  const confused = !!mine && cmp === 1 && h.life > 0 && w.parseLsp(mine.pdu).seq === h.seq && w.parseLsp(mine.pdu).seq > 0;

  if (h.life === 0 || confused) {
    if (!mine) {
      // 7.3.16.4 a: acknowledge, do not store.
      if (p2p) send(d, c, level, w.buildSnp({ type: level === 1 ? w.PDU.L1_PSNP : w.PDU.L2_PSNP, sysid: rt.sysid }, [{ id: h.id, seq: h.seq, checksum: h.checksum, life: 0 }], snpAuth(d, level)));
      return true;
    }
    if (self) {
      if (!alive(d, mine)) return true;
      if (cmp === 1) overtake(d, level, h.id, h.seq);
      else reply();
    } else if (cmp === 1) {
      store(d, level, confused ? w.purgeOf(pdu, rt.auth[level - 1] ?? undefined) : pdu);
      flood(d, level, h.id, confused ? undefined : c);
      if (!confused) ack();
    } else if (cmp === 0) {
      delete c.srm[k];
      ack();
    } else reply();
    return true;
  }
  if (self && !mine) {
    purgeForeign(d, level, pdu);
    return true;
  }
  if (cmp === 1) {
    if (self) overtake(d, level, h.id, h.seq);
    else {
      if (!h.id.endsWith("00") && !db[`${h.id.slice(0, 14)}00`]) return false; // a fragment without fragment 0
      store(d, level, pdu);
      flood(d, level, h.id, c);
      ack();
    }
  } else if (cmp === 0) {
    delete c.srm[k];
    ack();
  } else reply();
  return true;
}

/** process_snp (ISO 10589 7.3.15.2). */
function rxSnp(d: D, c: IsisCircuit, pdu: number[]): boolean {
  const { rt } = d;
  const s = w.parseSnp(pdu);
  const level: Level = s.type === w.PDU.L1_CSNP || s.type === w.PDU.L1_PSNP ? 1 : 2;
  if (!(c.level & level)) return true;
  if (!s.start && c.type === "lan" && !c.dr[level - 1].isDis) return true; // a PSNP is for the DIS
  if (!c.adjs.some((a) => a.level & level && (c.type === "p2p" || a.sysid === s.sysid))) return true;
  const t = w.parseTlvs(pdu, w.headerLength(pdu));
  if (!t) return false;
  const pw = rt.auth[level - 1];
  if (pw?.snp === "validate" && !w.authOk(pdu, t, pw)) return false;
  const db = rt.level[level - 1].lspdb;
  for (const e of t.entries) {
    const l = db[e.id];
    const k = key(level, e.id);
    if (l) {
      const cmp = compare(d, l, e.seq, e.checksum, e.life);
      if (cmp === 0) delete c.srm[k];
      else if (cmp === -1) {
        delete c.ssn[k];
        setSrm(d, c, level, e.id);
      } else if (e.id.startsWith(rt.sysid) && l.own) overtake(d, level, e.id, e.seq);
      else {
        setSsn(d, c, level, e.id);
        delete c.srm[k];
      }
    } else if (e.life && e.checksum && e.seq && !e.id.startsWith(rt.sysid) && (e.id.endsWith("00") || db[`${e.id.slice(0, 14)}00`])) {
      // Unknown here: a placeholder with sequence number 0, and a request in the next PSNP.
      const pduOf = w.buildLsp({ level, life: e.life, id: e.id, seq: 0, bits: 0 }, [], undefined);
      db[e.id] = { pdu: pduOf, life: e.life, atMs: d.now };
      setSsn(d, c, level, e.id);
    }
  }
  if (s.start) {
    const listed = new Set(t.entries.map((e) => e.id));
    for (const id of Object.keys(db)) if (id >= s.start && id <= s.end! && !listed.has(id) && alive(d, db[id])) setSrm(d, c, level, id);
  }
  return true;
}

function receive(d: D, c: IsisCircuit, pdu: number[], snpa: string): void {
  const { rt } = d;
  rt.rx[pdu[4]] = (rt.rx[pdu[4]] ?? 0) + 1;
  let ok = true;
  if (c.passive) ok = false;
  else if (pdu[4] <= w.PDU.P2P_IIH) {
    const why = rxHello(d, c, pdu, snpa);
    ok = !why;
    if (why && c.refused !== why && why === OWN_SYSID) logEvent(d.device, d.now, "WARNING", "bgp#isisd", `ISIS-Adj (${rt.tag}): Received IIH with own sysid on ${c.name} - discard`);
    if (why && c.refused !== why) emit(d, "ISIS_NEIGHBOR", `IS-IS hello from ${isisName(d.device, rt, w.parseHello(pdu).sysid)} on ${c.name} ignored: ${why}`, c);
    c.refused = why;
  } else ok = w.isLsp(pdu[4]) ? rxLsp(d, c, pdu, snpa) : rxSnp(d, c, pdu);
  if (!ok) rt.drop[pdu[4]] = (rt.drop[pdu[4]] ?? 0) + 1;
}

// --- SPF (isis_spf.c) ----------------------------------------------------------------------------

/** enum vertextype. */
export const VTYPE = { PSEUDO_IS: 1, PSEUDO_TE_IS: 2, IS: 3, TE_IS: 4, IP_INTERNAL: 6, IP_EXTERNAL: 7, IP_TE: 8 } as const;
const isNode = (t: number) => t <= VTYPE.TE_IS;

function spf(d: D, level: Level): IsisVertex[] {
  const { rt } = d;
  const db = rt.level[level - 1].lspdb;
  const fragsOf = (node: string) => Object.keys(db).filter((id) => id.startsWith(node) && alive(d, db[id])).sort();
  const maxPath = wideOn(rt) ? MAX_WIDE_PATH : MAX_NARROW_PATH;
  const paths: IsisVertex[] = [];
  const done = new Set<string>();
  const tents = new Map<string, IsisVertex>();
  const root: IsisVertex = { type: wideOn(rt) ? VTYPE.TE_IS : VTYPE.IS, id: `${rt.sysid}00`, dist: 0, depth: 0, adjs: [], parents: [] };
  if (!alive(d, db[`${rt.sysid}0000`])) return [];
  const level2Up = rt.circuits.some((c) => upAdjs(c, 2).length);

  /** process_N / isis_spf_add_local: `adjs` are the first hops this path uses. */
  const offer = (type: number, id: string, dist: number, depth: number, parent: IsisVertex, adjs: IsisVertex["adjs"]) => {
    const k = `${type}|${id}`;
    if (dist > maxPath || done.has(k)) return;
    const old = tents.get(k);
    if (old && old.dist < dist) return;
    if (old && old.dist === dist) {
      for (const a of adjs) if (!old.adjs.some((x) => x.sysid === a.sysid && x.ifId === a.ifId)) old.adjs.push(a);
      if (!old.parents.some((p) => p.id === parent.id && p.type === parent.type)) old.parents.push({ id: parent.id, type: parent.type });
      return;
    }
    tents.delete(k);
    tents.set(k, { type, id, dist, depth, adjs: [...adjs], parents: [{ id: parent.id, type: parent.type }] });
  };
  const isRows = (t: w.Tlvs) => [
    ...(narrowOn(rt) ? t.isReach.map((r) => ({ ...r, type: isPseudo(r.id) ? VTYPE.PSEUDO_IS : VTYPE.IS })) : []),
    ...(wideOn(rt) ? t.extIs.map((r) => ({ ...r, type: isPseudo(r.id) ? VTYPE.PSEUDO_TE_IS : VTYPE.TE_IS })) : []),
  ];
  const ipRows = (t: w.Tlvs) => [
    ...(narrowOn(rt) ? [...t.ipInt.map((r) => ({ ...r, type: VTYPE.IP_INTERNAL as number })), ...t.ipExt.map((r) => ({ ...r, type: VTYPE.IP_EXTERNAL as number }))] : []),
    ...(wideOn(rt) ? t.extIp.map((r) => ({ ...r, type: VTYPE.IP_TE as number })) : []),
  ];

  const processLsp = (node: string, dist: number, depth: number, parent: IsisVertex) => {
    const frags = fragsOf(node);
    if (!frags[0]?.endsWith("00")) return;
    const pseudo = isPseudo(node);
    const first = w.parseTlvs(db[frags[0]].pdu, w.LSP_HDR);
    if (!first || (!pseudo && !first.protocols?.includes(w.NLPID_IP))) return;
    const bits = w.parseLsp(db[frags[0]].pdu).bits;
    for (const f of frags) {
      const t = w.parseTlvs(db[f].pdu, w.LSP_HDR);
      if (!t) continue;
      // An overloaded router is not used for transit.
      if (pseudo || !(bits & w.LSP_OL)) for (const r of isRows(t)) if (r.id !== root.id) offer(r.type, r.id, dist + r.metric, depth + 1, parent, parent.adjs);
      if (!pseudo) for (const r of ipRows(t)) offer(r.type, `${r.dest}/${r.prefix}`, dist + r.metric, depth + 1, parent, parent.adjs);
      if (bits & w.LSP_ATT && rt.isType & 1 && !level2Up) offer(VTYPE.IP_INTERNAL, "0.0.0.0/0", dist, depth + 1, parent, parent.adjs);
    }
  };

  paths.push(root);
  done.add(`${root.type}|${root.id}`);
  const firstHop = (sysid: string, c: IsisCircuit, a: IsisAdj) => ({ sysid, ifId: c.ifId, ifName: c.name, nh: a.ips.find((ip) => c.ips.some((x) => sameSubnet(ip, x.address, x.prefix))) ?? a.ips[0] });
  const usedLinks = new Set<string>();
  for (const f of fragsOf(root.id)) {
    const t = w.parseTlvs(db[f].pdu, w.LSP_HDR)!;
    for (const r of ipRows(t)) if (r.type !== VTYPE.IP_EXTERNAL) offer(VTYPE.IP_INTERNAL, `${r.dest}/${r.prefix}`, 0, 1, root, []);
    for (const r of isRows(t)) {
      const te = r.type === VTYPE.PSEUDO_TE_IS || r.type === VTYPE.TE_IS;
      if (isPseudo(r.id)) {
        if (!alive(d, db[`${r.id}00`])) continue;
        processLsp(r.id, r.metric, 0, root);
        const c = rt.circuits.find((x) => x.type === "lan" && x.dr[level - 1].desig === r.id);
        const members = w.parseTlvs(db[`${r.id}00`].pdu, w.LSP_HDR);
        for (const m of members ? isRows(members) : []) {
          const a = c && upAdjs(c, level).find((x) => `${x.sysid}00` === m.id);
          if (a && te === (m.type === VTYPE.TE_IS)) offer(m.type, m.id, r.metric, 1, root, [firstHop(a.sysid, c!, a)]);
        }
      } else {
        // Parallel links: each entry of our LSP stands for one circuit.
        const c = rt.circuits.find((x) => x.type === "p2p" && !usedLinks.has(`${r.type}|${x.ifId}`) && upAdjs(x, level).some((a) => `${a.sysid}00` === r.id) && linkMetric(rt, x, level) === r.metric);
        if (!c || !alive(d, db[`${r.id}00`])) continue;
        usedLinks.add(`${r.type}|${c.ifId}`);
        offer(r.type, r.id, r.metric, 1, root, [firstHop(c.adjs[0].sysid, c, c.adjs[0])]);
      }
    }
  }
  while (tents.size) {
    let best: IsisVertex | undefined;
    for (const v of tents.values()) if (!best || v.dist < best.dist || (v.dist === best.dist && v.type < best.type)) best = v;
    const k = `${best!.type}|${best!.id}`;
    tents.delete(k);
    done.add(k);
    paths.push(best!);
    if (isNode(best!.type)) processLsp(best!.id, best!.dist, best!.depth, best!);
  }
  return paths;
}

/** Prefix → cost and next hops; the wide-metric path wins over a narrow one. Our own prefixes have no next hop and give no route. */
function levelRoutes(paths: IsisVertex[]): Map<string, IsisVertex> {
  const out = new Map<string, IsisVertex>();
  for (const v of paths) {
    if (isNode(v.type) || !v.adjs.length) continue;
    const te = v.type === VTYPE.IP_TE;
    const old = out.get(v.id);
    if (!old || te || (v.dist < old.dist && old.type !== VTYPE.IP_TE)) out.set(v.id, v);
  }
  return out;
}

function installRoutes(d: D): void {
  const merged = new Map([...levelRoutes(d.rt.level[1].paths), ...levelRoutes(d.rt.level[0].paths)]);
  const table = d.device.routingTable;
  const prev = table.filter((r) => r.type === "isis");
  const next: Route[] = [...merged].flatMap(([p, v]) => {
    const [destination, len] = p.split("/");
    return v.adjs.filter((a) => a.nh).map((a) => ({ destination, prefix: Number(len), nextHop: a.nh!, interfaceId: a.ifId, type: "isis" as const, metric: v.dist, distance: 115 }));
  });
  const strip = (l: Route[]) => JSON.stringify(l.map(({ installedAtMs: _t, ...rest }) => rest));
  if (strip(prev) === strip(next)) return;
  carryInstallTime(prev, next, d.now);
  for (const r of next) if (!prev.some((p) => p.destination === r.destination && p.prefix === r.prefix && p.nextHop === r.nextHop)) emit(d, "ISIS_ROUTE", `IS-IS route ${r.destination}/${r.prefix} via ${r.nextHop} (cost ${r.metric})`);
  d.device.routingTable = [...table.filter((r) => r.type !== "isis"), ...next];
}

const spfDueAt = (lv: LevelRt) => (lv.spfMs === undefined ? 0 : lv.spfMs + SPF_MIN_MS);

function runSpf(d: D): void {
  let ran = false;
  for (const level of LEVELS) {
    const lv = d.rt.level[level - 1];
    if (!lv.spfDirty || !(d.rt.isType & level) || d.now < spfDueAt(lv)) continue;
    const t0 = performance.now();
    lv.paths = spf(d, level);
    lv.spfUs = Math.round((performance.now() - t0) * 1000);
    lv.spfRuns++;
    lv.spfMs = d.now;
    lv.spfDirty = false;
    ran = true;
  }
  if (ran) installRoutes(d);
}

// --- instance -------------------------------------------------------------------------------------

const ISIS_IF_DEFAULTS = { metric: METRIC_DEFAULT, hello: 3, mult: 10, priority: PRIORITY_DEFAULT, csnp: 10, psnp: 2 } as const;

/** Everything the running instance depends on; a change makes the daemon due at once. */
function computeSig(device: Device): string {
  const cfg = liveIsisConfig(device);
  if (!cfg) return "";
  const i = cfg.instance;
  const rib = i.redistribute?.length || i.defaultInfo?.length ? device.routingTable.filter((r) => r.type !== "isis").map((r) => [r.type, r.destination, r.prefix, r.nextHop, r.vrf]) : 0;
  return JSON.stringify([cfg, isisHostname(device), device.config.features?.vrf, rib, device.interfaces.map((x) => [x.id, x.name, x.mac, x.ipv4, x.adminState, x.operState, x.mtu])]);
}

function circuitDown(d: D, c: IsisCircuit, physicallyUp: boolean): void {
  for (const a of [...c.adjs]) setAdj(d, c, a, "Down", "circuit is being brought down");
  for (const l of LEVELS) {
    if (c.type === "lan" && c.dr[l - 1].isDis) resign(d, c, l);
    // One more hello, without neighbours: the far end drops the adjacency right away.
    if (physicallyUp && !c.passive && c.level & l && (c.type === "lan" || l === (c.level & 1 ? 1 : 2))) sendHello(d, c, l);
  }
  d.rt.circuits = d.rt.circuits.filter((x) => x !== c);
}

function circuitUp(d: D, s: CircuitSpec, psig: string): void {
  const used = d.rt.circuits;
  const active = !s.passive;
  const lan = s.type === "lan";
  // isis_circuit_id_gen: from the interface index, moved up until it is free.
  let id = lan && active ? (d.device.interfaces.findIndex((i) => i.id === s.iface.id) + 1) & 0xff || 1 : 0;
  while (id && used.some((c) => c.id === id)) id = (id % 255) + 1;
  let idx = 0;
  while (used.some((c) => c.idx === idx)) idx++;
  const timer = (l: Level) => (active && s.level & l ? d.now + TRIGGERED_IIH_MS : null);
  const dr = (l: Level): IsisDr => ({ isDis: false, desig: NO_NODE, ...(lan && active && s.level & l ? { runDue: d.now + 2000 * (s.cfg.hello?.[l - 1] ?? ISIS_IF_DEFAULTS.hello) } : {}) });
  used.push({
    name: s.iface.name, ifId: s.iface.id, mac: s.iface.mac, id, idx, type: s.type, level: s.level, passive: s.passive, ips: s.ips, psig,
    metric: [0, 0], hello: [0, 0], mult: [0, 0], priority: [0, 0], csnp: [0, 0], psnp: [0, 0],
    helloDue: s.type === "p2p" ? [active ? d.now + TRIGGERED_IIH_MS : null, null] : [timer(1), timer(2)],
    csnpDue: [null, null], psnpDue: [null, null], dr: [dr(1), dr(2)], adjs: [], srm: {}, ssn: {},
  });
}

function reconcile(d: D): void {
  const { device, rt } = d;
  const cfg = d.cfg!;
  const i = cfg.instance;
  rt.tag = i.tag;
  rt.areas = i.nets.map((n) => parseNet(n).area);
  rt.auth = [i.areaPassword ?? null, i.domainPassword ?? null];
  rt.logAdj = i.logAdjacencyChanges;
  const style = i.metricStyle ?? "wide";
  if (rt.metricStyle !== style) for (const l of LEVELS) rt.level[l - 1].spfDirty = true;
  rt.metricStyle = style;
  const specs = isisCircuits(device, cfg);
  const psigOf = (s: CircuitSpec) => JSON.stringify([s.iface.mac, s.type, s.level, s.passive, s.ips]);
  for (const c of [...rt.circuits]) {
    const s = specs.find((x) => x.iface.id === c.ifId);
    if (!s?.up || psigOf(s) !== c.psig) circuitDown(d, c, !!s?.up || (!s && device.interfaces.some((x) => x.id === c.ifId && x.operState === "up" && x.adminState === "up")));
  }
  rt.isType = i.isType ?? 3;
  for (const l of LEVELS) if (!(rt.isType & l) && Object.keys(rt.level[l - 1].lspdb).length) rt.level[l - 1] = newLevel();
  for (const s of specs.filter((x) => x.up)) if (!rt.circuits.some((c) => c.ifId === s.iface.id)) circuitUp(d, s, psigOf(s));
  for (const c of rt.circuits) {
    const p = cfg.ifs[c.name];
    for (const k of Object.keys(ISIS_IF_DEFAULTS) as (keyof typeof ISIS_IF_DEFAULTS)[]) c[k] = p[k] ?? [ISIS_IF_DEFAULTS[k], ISIS_IF_DEFAULTS[k]];
    c.padding = p.padding;
    c.noThreeWay = p.noThreeWay;
    c.password = p.password;
  }
  const order = (c: IsisCircuit) => device.interfaces.findIndex((x) => x.id === c.ifId);
  rt.circuits.sort((a, b) => order(a) - order(b));
  installRoutes(d);
}

const newLevel = (): LevelRt => ({ lspdb: {}, generated: 0, purged: 0, spfUs: 0, spfRuns: 0, paths: [] });

function teardown(d: D): void {
  // A stopped container kills isisd (stopsignal=KILL): nobody is left to send a last hello.
  const running = featureEnabled(d.device, "bgp");
  for (const c of [...d.rt.circuits]) circuitDown(d, c, running && d.device.interfaces.some((x) => x.id === c.ifId && x.operState === "up" && x.adminState === "up"));
  d.rt.level = [newLevel(), newLevel()];
  installRoutes(d);
  delete d.device.config.features![ISISD_KEY];
}

/** Send what the SRM flags ask for. */
function sendFlagged(d: D): void {
  for (const c of d.rt.circuits) {
    for (const [k, f] of Object.entries(c.srm)) {
      if (f.due > d.now) continue;
      const level = Number(k[0]) as Level;
      const l = d.rt.level[level - 1].lspdb[k.slice(2)];
      if (!l || w.parseLsp(l.pdu).seq === 0 || l.pdu.length > pduSize(d, c)) {
        delete c.srm[k]; // gone, or too long for this interface (send_lsp gives up on it)
        continue;
      }
      if (f.sent) d.rt.rxmt++;
      send(d, c, level, w.withLife(l.pdu, lspLife(l, d.now)));
      // On a LAN the next CSNP repairs a loss; on a point-to-point circuit the LSP is repeated until acknowledged.
      if (c.type === "lan") delete c.srm[k];
      else c.srm[k] = { due: d.now + RXMT_MS, sent: true };
    }
  }
}

function withInstance(ctx: SimContext, device: Device, now: number, fn: (d: D) => void): void {
  const cfg = liveIsisConfig(device);
  let rt = isisRuntime(device);
  const sysid = cfg && parseNet(cfg.instance.nets[0]).sysid;
  if (rt && rt.sysid !== sysid) {
    teardown({ ctx, device, rt, now });
    rt = undefined;
  }
  if (cfg) {
    if (!rt) {
      rt = { sig: "", tag: cfg.instance.tag, sysid: sysid!, areas: [], isType: 3, metricStyle: "wide", auth: [null, null], startedMs: now, circuits: [], level: [newLevel(), newLevel()], hosts: {}, tx: {}, rx: {}, drop: {}, rxmt: 0, genDue: now };
      (device.config.features ??= {})[ISISD_KEY] = rt;
    }
    const d: D = { ctx, device, cfg, rt, now };
    const sig = computeSig(device);
    if (rt.sig !== sig) {
      reconcile(d);
      rt.sig = sig;
    }
    fn(d);
    generate(d);
    sendFlagged(d);
    runSpf(d);
    rt.genDue = generationDue(d);
  }
  flush();
}

// --- daemon registration ----------------------------------------------------------------------------

const dueOf = (t: number | null | undefined) => t ?? Infinity;

function nextDue(device: Device, now: number): number | undefined {
  const rt = isisRuntime(device);
  if (!rt && !isisConfig(device)) return undefined;
  const sig = computeSig(device);
  if (sig !== (rt?.sig ?? "")) return now;
  if (!rt) return undefined;
  let due = Infinity;
  for (const c of rt.circuits) {
    for (const t of [...c.helloDue, ...c.csnpDue, ...c.psnpDue, c.dr[0].runDue, c.dr[1].runDue]) due = Math.min(due, dueOf(t));
    for (const a of c.adjs) due = Math.min(due, a.lastMs + a.hold * 1000);
    for (const f of Object.values(c.srm)) due = Math.min(due, f.due);
  }
  for (const lv of rt.level) {
    if (lv.spfDirty) due = Math.min(due, spfDueAt(lv));
    for (const l of Object.values(lv.lspdb)) due = Math.min(due, ageDue(l));
  }
  return Math.min(due, rt.genDue);
}

function tick(ctx: SimContext, device: Device, now: number): boolean {
  withInstance(ctx, device, now, (d) => {
    for (const c of [...d.rt.circuits]) {
      for (const a of [...c.adjs]) if (now >= a.lastMs + a.hold * 1000) setAdj(d, c, a, "Down", "holding time expired");
      for (const level of LEVELS) {
        const i = level - 1;
        const dr = c.dr[i];
        if (dueOf(dr.runDue) <= now) {
          dr.runDue = undefined;
          dr.elect = true;
        }
        if (dueOf(c.helloDue[i]) <= now) {
          if (dr.elect) elect(d, c, level);
          sendHello(d, c, level);
          c.helloDue[i] = now + c.hello[i] * 1000;
        }
        if (dueOf(c.csnpDue[i]) <= now) {
          sendCsnp(d, c, level);
          c.csnpDue[i] = now + c.csnp[i] * 1000;
        }
        if (dueOf(c.psnpDue[i]) <= now) {
          sendPsnp(d, c, level);
          c.psnpDue[i] = null;
        }
      }
    }
    age(d);
  });
  return true;
}

const ISIS_MACS = new Set([w.ALL_L1_ISS, w.ALL_L2_ISS, w.ALL_ISS]);

function receiveL2(ctx: SimContext, device: Device, ingress: NetInterface, frame: Frame): boolean {
  if (!ISIS_MACS.has(frame.ethernet.dstMac.toUpperCase())) return false;
  const pdu = w.isisPdu(frame);
  if (!pdu) return false;
  if (!liveIsisConfig(device)) return true; // isisd has no circuit on this interface
  withInstance(ctx, device, ctx.wallNow(), (d) => {
    const c = d.rt.circuits.find((x) => x.ifId === ingress.id && x.type !== "loopback");
    if (c) receive(d, c, pdu, frame.ethernet.srcMac);
  });
  return true;
}

registerDaemon({ id: "isis", nextDue, tick, receiveL2, describe: w.describeIsis });
