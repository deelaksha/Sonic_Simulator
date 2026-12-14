/**
 * IS-IS PDUs as bytes (ISO/IEC 10589 clause 9, RFC 1195, RFC 5305, RFC 5303,
 * RFC 5304), laid out the way FRR isisd writes them (isisd/isis_pdu.c
 * fill_fixed_hdr / put_hello_hdr, isis_lsp.c lsp_pack_pdu, isis_tlvs.c
 * pack_tlvs). A PDU follows the 802.2 LLC header FE FE 03.
 *
 * System ids, node ids and LSP ids are lower-case hex strings without dots
 * (12 / 14 / 16 digits), which compare in protocol order.
 */
import { hmac, md5 } from "./snmp-crypto";
import { Frame } from "../models/packet";
import { prefixToMask } from "../models/ip";

export const ALL_L1_ISS = "01:80:C2:00:00:14";
export const ALL_L2_ISS = "01:80:C2:00:00:15";
/** RFC 5309: point-to-point over LAN. */
export const ALL_ISS = "09:00:2B:00:00:05";
const LLC = [0xfe, 0xfe, 0x03];

export const PDU = { L1_IIH: 15, L2_IIH: 16, P2P_IIH: 17, L1_LSP: 18, L2_LSP: 20, L1_CSNP: 24, L2_CSNP: 25, L1_PSNP: 26, L2_PSNP: 27 } as const;
const HDR_LEN: Record<number, number> = { 15: 27, 16: 27, 17: 20, 18: 27, 20: 27, 24: 33, 25: 33, 26: 17, 27: 17 };
export const isLsp = (t: number) => t === PDU.L1_LSP || t === PDU.L2_LSP;

export const TLV = { AREA: 1, IS_REACH: 2, LAN_NBR: 6, PADDING: 8, LSP_ENTRY: 9, AUTH: 10, EXT_IS: 22, IP_INT: 128, PROTO: 129, IP_EXT: 130, IP_ADDR: 132, TE_RID: 134, EXT_IP: 135, HOSTNAME: 137, THREE_WAY: 240, ROUTER_CAP: 242 } as const;

export const LSP_ATT = 0x08;
export const LSP_OL = 0x04;
export const LSP_HDR = 27;
export const NLPID_IP = 0xcc;

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
export const rd16 = (b: number[], o: number) => (b[o] << 8) | b[o + 1];
export const rd32 = (b: number[], o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
export const toHex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h: string) => (h.match(/../g) ?? []).map((x) => parseInt(x, 16));
const ipBytes = (ip: string) => ip.split(".").map(Number);
const ipText = (b: number[]) => b.slice(0, 4).join(".");
export const macHex = (mac: string) => mac.replace(/:/g, "").toLowerCase();

/** "0000.0000.0001", "0000.0000.0001.02" or "0000.0000.0001.02-00" (FRR %pSY / %pPN / %pLS). */
export function idText(h: string): string {
  const sys = `${h.slice(0, 4)}.${h.slice(4, 8)}.${h.slice(8, 12)}`;
  return h.length === 12 ? sys : `${sys}.${h.slice(12, 14)}${h.length === 16 ? `-${h.slice(14)}` : ""}`;
}

/** "490001" → "49.0001" (FRR %pIS). */
export const areaText = (h: string) => fromHex(h).map((_, i, a) => h.slice(2 * i, 2 * i + 2) + (i % 2 === 0 && i < a.length - 1 ? "." : "")).join("");

// --- checksum (ISO 8473 annex C, FRR lib/checksum.c fletcher_checksum) --------

function fletcherSums(b: number[]): [number, number] {
  let c0 = 0;
  let c1 = 0;
  for (const x of b) {
    c0 = (c0 + x) % 255;
    c1 = (c1 + c0) % 255;
  }
  return [c0, c1];
}

/** Check bytes for `b` with the checksum field at `offset`. */
export function fletcher(b: number[], offset: number): [number, number] {
  const z = [...b];
  z[offset] = z[offset + 1] = 0;
  const [c0, c1] = fletcherSums(z);
  let x = ((b.length - offset - 1) * c0 - c1) % 255;
  if (x <= 0) x += 255;
  let y = 510 - c0 - x;
  if (y > 255) y -= 255;
  return [x, y];
}

/** An LSP's checksum covers the LSP id to the end (offset 12). A zero checksum (purge) is not verified. */
export function lspChecksumOk(pdu: number[]): boolean {
  if (pdu[24] === 0 && pdu[25] === 0) return true;
  const [c0, c1] = fletcherSums(pdu.slice(12));
  return pdu[24] !== 0 && pdu[25] !== 0 && c0 === 0 && c1 === 0;
}

// --- TLVs ---------------------------------------------------------------------

export interface Tlv {
  t: number;
  v: number[];
}
export interface Auth {
  type: "clear" | "md5";
  password: string;
}

/** Split entries over as many TLVs of at most 255 bytes as needed; `lead` opens the value of each. */
const chunk = (t: number, entries: number[][], lead: number[] = []): Tlv[] => {
  const out: Tlv[] = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    if (last && last.v.length + e.length <= 255) last.v.push(...e);
    else out.push({ t, v: [...lead, ...e] });
  }
  return out;
};

const AUTH_CLEAR = 1;
const AUTH_MD5 = 54;
const bytesOf = (s: string) => Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** HMAC-MD5 value is filled in once the whole PDU is known (RFC 5304). */
export const tlvAuth = (a: Auth | undefined): Tlv[] => (!a ? [] : [{ t: TLV.AUTH, v: a.type === "clear" ? [AUTH_CLEAR, ...bytesOf(a.password)] : [AUTH_MD5, ...new Array(16).fill(0)] }]);
export const tlvAreas = (areas: string[]): Tlv[] => chunk(TLV.AREA, areas.map((a) => [a.length / 2, ...fromHex(a)]));
export const tlvProtocols = (): Tlv => ({ t: TLV.PROTO, v: [NLPID_IP] });
export const tlvIpAddrs = (ips: string[]): Tlv[] => chunk(TLV.IP_ADDR, ips.map(ipBytes));
export const tlvLanNbrs = (macs: string[]): Tlv[] => chunk(TLV.LAN_NBR, macs.map(fromHex));
export const tlvHostname = (h: string): Tlv => ({ t: TLV.HOSTNAME, v: bytesOf(h).slice(0, 255) });
export const tlvTeRouterId = (ip: string): Tlv => ({ t: TLV.TE_RID, v: ipBytes(ip) });
export const tlvRouterCap = (ip: string): Tlv => ({ t: TLV.ROUTER_CAP, v: [...ipBytes(ip), 0] });
export interface ThreeWay {
  state: number; // 0 up, 1 initializing, 2 down
  localId: number;
  nbr?: string;
  nbrId?: number;
}
export const tlvThreeWay = (w: ThreeWay): Tlv => ({ t: TLV.THREE_WAY, v: [w.state, ...u32(w.localId), ...(w.nbr ? [...fromHex(w.nbr), ...u32(w.nbrId ?? 0)] : [])] });

export interface IsReach {
  id: string; // node id, 14 digits
  metric: number;
}
export interface IpReach {
  dest: string;
  prefix: number;
  metric: number;
  down?: boolean;
}
export interface LspEntry {
  id: string;
  seq: number;
  checksum: number;
  life: number;
}
const NO_TOS = [0x80, 0x80, 0x80]; // delay / expense / error metrics not supported
/** The leading octet is the virtual flag (ISO 10589 9.9). */
export const tlvIsReach = (l: IsReach[]): Tlv[] => chunk(TLV.IS_REACH, l.map((r) => [r.metric, ...NO_TOS, ...fromHex(r.id)]), [0]);
export const tlvExtIs = (l: IsReach[]): Tlv[] => chunk(TLV.EXT_IS, l.map((r) => [...fromHex(r.id), ...u32(r.metric).slice(1), 0]));
export const tlvIpInt = (l: IpReach[]): Tlv[] => chunk(TLV.IP_INT, l.map((r) => [r.metric, ...NO_TOS, ...ipBytes(r.dest), ...ipBytes(prefixToMask(r.prefix))]));
export const tlvExtIp = (l: IpReach[]): Tlv[] => chunk(TLV.EXT_IP, l.map((r) => [...u32(r.metric), (r.down ? 0x80 : 0) | r.prefix, ...ipBytes(r.dest).slice(0, Math.ceil(r.prefix / 8))]));
export const tlvLspEntries = (l: LspEntry[]): Tlv[] => chunk(TLV.LSP_ENTRY, l.map((e) => [...u16(e.life), ...fromHex(e.id), ...u32(e.seq), ...u16(e.checksum)]));

export interface Tlvs {
  areas: string[];
  protocols?: number[];
  hostname?: string;
  lanNbrs: string[];
  ips: string[];
  teRouterId?: string;
  routerCap?: { id: string; flags: number };
  threeWay?: ThreeWay;
  entries: LspEntry[];
  /** Narrow (TLV 2) and wide (TLV 22) IS neighbours. */
  isReach: IsReach[];
  extIs: IsReach[];
  ipInt: IpReach[];
  ipExt: IpReach[];
  extIp: IpReach[];
  auth?: { type: number; value: number[]; offset: number };
  padding: number;
}

const maskLen = (b: number[]) => b.reduce((n, x) => n + x.toString(2).replace(/0/g, "").length, 0);

/** Decode the TLVs that start at `from`. Returns undefined when a TLV runs past the end of the PDU. */
export function parseTlvs(pdu: number[], from: number): Tlvs | undefined {
  const r: Tlvs = { areas: [], lanNbrs: [], ips: [], entries: [], isReach: [], extIs: [], ipInt: [], ipExt: [], extIp: [], padding: 0 };
  let o = from;
  while (o < pdu.length) {
    const t = pdu[o];
    const len = pdu[o + 1];
    if (len === undefined || o + 2 + len > pdu.length) return undefined;
    const v = pdu.slice(o + 2, o + 2 + len);
    const each = (n: number, fn: (e: number[]) => void, start = 0) => {
      for (let i = start; i + n <= v.length; i += n) fn(v.slice(i, i + n));
    };
    if (t === TLV.AREA) for (let i = 0; i < len; i += 1 + v[i]) r.areas.push(toHex(v.slice(i + 1, i + 1 + v[i])));
    else if (t === TLV.PROTO) r.protocols = v;
    else if (t === TLV.HOSTNAME) r.hostname = String.fromCharCode(...v);
    else if (t === TLV.LAN_NBR) each(6, (e) => r.lanNbrs.push(toHex(e)));
    else if (t === TLV.IP_ADDR) each(4, (e) => r.ips.push(ipText(e)));
    else if (t === TLV.TE_RID) r.teRouterId = ipText(v);
    else if (t === TLV.ROUTER_CAP) r.routerCap = { id: ipText(v), flags: v[4] };
    else if (t === TLV.THREE_WAY) r.threeWay = { state: v[0], localId: rd32(v, 1), ...(len >= 15 ? { nbr: toHex(v.slice(5, 11)), nbrId: rd32(v, 11) } : {}) };
    else if (t === TLV.LSP_ENTRY) each(16, (e) => r.entries.push({ life: rd16(e, 0), id: toHex(e.slice(2, 10)), seq: rd32(e, 10), checksum: rd16(e, 14) }));
    else if (t === TLV.IS_REACH) each(11, (e) => r.isReach.push({ metric: e[0] & 0x3f, id: toHex(e.slice(4)) }), 1);
    else if (t === TLV.IP_INT || t === TLV.IP_EXT) each(12, (e) => r[t === TLV.IP_INT ? "ipInt" : "ipExt"].push({ metric: e[0] & 0x3f, dest: ipText(e.slice(4)), prefix: maskLen(e.slice(8)) }));
    else if (t === TLV.EXT_IS) for (let i = 0; i + 11 <= len; i += 11 + v[i + 10]) r.extIs.push({ id: toHex(v.slice(i, i + 7)), metric: rd32([0, ...v.slice(i + 7, i + 10)], 0) });
    else if (t === TLV.EXT_IP) {
      for (let i = 0; i + 5 <= len; ) {
        const prefix = v[i + 4] & 0x3f;
        const n = Math.ceil(prefix / 8);
        r.extIp.push({ metric: rd32(v, i), prefix, down: !!(v[i + 4] & 0x80), dest: ipText([...v.slice(i + 5, i + 5 + n), 0, 0, 0, 0]) });
        i += 5 + n + (v[i + 4] & 0x40 ? 1 + v[i + 5 + n] : 0);
      }
    } else if (t === TLV.AUTH) r.auth = { type: v[0], value: v.slice(1), offset: o + 3 };
    else if (t === TLV.PADDING) r.padding += 2 + len;
    o += 2 + len;
  }
  return r;
}

// --- PDUs ---------------------------------------------------------------------

const tlvBytes = (tlvs: Tlv[]) => tlvs.flatMap((t) => [t.t, t.v.length, ...t.v]);
const fixedHeader = (type: number) => [0x83, HDR_LEN[type], 1, 0, type, 1, 0, 0];

/** RFC 5304: HMAC-MD5 over the PDU with the digest (and an LSP's lifetime and checksum) zero. */
function digest(pdu: number[], offset: number, password: string): number[] {
  const z = [...pdu];
  z.fill(0, offset, offset + 16);
  if (isLsp(z[4])) {
    z.fill(0, 10, 12);
    z.fill(0, 24, 26);
  }
  return hmac(md5, bytesOf(password), z);
}

function sign(pdu: number[], auth: Auth | undefined): number[] {
  if (auth?.type === "md5") {
    const at = parseTlvs(pdu, HDR_LEN[pdu[4]])!.auth!.offset;
    digest(pdu, at, auth.password).forEach((x, i) => (pdu[at + i] = x));
  }
  return pdu;
}

/** isis_tlvs_auth_is_valid: without a configured password everything passes. */
export function authOk(pdu: number[], tlvs: Tlvs, auth: Auth | undefined): boolean {
  if (!auth) return true;
  const a = tlvs.auth;
  if (!a || a.type !== (auth.type === "md5" ? AUTH_MD5 : AUTH_CLEAR)) return false;
  const want = auth.type === "md5" ? digest(pdu, a.offset, auth.password) : bytesOf(auth.password);
  return toHex(want) === toHex(a.value);
}

export interface Hello {
  type: number;
  circuitType: number;
  sysid: string;
  hold: number;
  priority?: number;
  lanId?: string;
}

/** `padTo`: pad the PDU with TLV 8 to this length (add_padding). */
export function buildHello(h: Hello, tlvs: Tlv[], padTo: number | undefined, auth: Auth | undefined): number[] {
  const pdu = [...fixedHeader(h.type), h.circuitType, ...fromHex(h.sysid), ...u16(h.hold), 0, 0, ...(h.type === PDU.P2P_IIH ? [0] : [h.priority!, ...fromHex(h.lanId!)]), ...tlvBytes(tlvs)];
  while (padTo !== undefined && padTo - pdu.length >= 2) {
    const room = padTo - pdu.length - 2;
    const n = room > 255 ? (room === 256 ? 254 : 255) : room;
    pdu.push(TLV.PADDING, n, ...new Array(n).fill(0));
  }
  [pdu[17], pdu[18]] = u16(pdu.length);
  return sign(pdu, auth);
}

export const parseHello = (p: number[]): Hello & { length: number } => ({
  type: p[4],
  circuitType: p[8] & 3,
  sysid: toHex(p.slice(9, 15)),
  hold: rd16(p, 15),
  length: rd16(p, 17),
  ...(p[4] === PDU.P2P_IIH ? {} : { priority: p[19], lanId: toHex(p.slice(20, 27)) }),
});

export interface LspHeader {
  level: 1 | 2;
  length: number;
  life: number;
  id: string;
  seq: number;
  checksum: number;
  bits: number;
}

export const parseLsp = (p: number[]): LspHeader => ({
  level: p[4] === PDU.L1_LSP ? 1 : 2,
  length: rd16(p, 8),
  life: rd16(p, 10),
  id: toHex(p.slice(12, 20)),
  seq: rd32(p, 20),
  checksum: rd16(p, 24),
  bits: p[26],
});

export function buildLsp(h: { level: 1 | 2; life: number; id: string; seq: number; bits: number }, tlvs: Tlv[], auth: Auth | undefined): number[] {
  const body = tlvBytes(tlvs);
  const pdu = sign([...fixedHeader(h.level === 1 ? PDU.L1_LSP : PDU.L2_LSP), ...u16(LSP_HDR + body.length), ...u16(h.life), ...fromHex(h.id), ...u32(h.seq), 0, 0, h.bits, ...body], auth);
  [pdu[24], pdu[25]] = fletcher(pdu.slice(12), 12);
  return pdu;
}

/** lsp_purge: header only, remaining lifetime and checksum zero (plus authentication when configured). */
export function purgeOf(pdu: number[], auth: Auth | undefined): number[] {
  const p = [...pdu.slice(0, LSP_HDR), ...tlvBytes(tlvAuth(auth))];
  [p[8], p[9]] = u16(p.length);
  p.fill(0, 10, 12);
  p.fill(0, 24, 26);
  return sign(p, auth);
}

export const withLife = (pdu: number[], life: number): number[] => [...pdu.slice(0, 10), ...u16(life), ...pdu.slice(12)];

export interface Snp {
  type: number;
  sysid: string;
  start?: string;
  end?: string;
}

export function buildSnp(h: Snp, entries: LspEntry[], auth: Auth | undefined): number[] {
  const range = h.start ? [...fromHex(h.start), ...fromHex(h.end!)] : [];
  const pdu = [...fixedHeader(h.type), 0, 0, ...fromHex(h.sysid), 0, ...range, ...tlvBytes([...tlvAuth(auth), ...tlvLspEntries(entries)])];
  [pdu[8], pdu[9]] = u16(pdu.length);
  return sign(pdu, auth);
}

export const parseSnp = (p: number[]): Snp => ({
  type: p[4],
  sysid: toHex(p.slice(10, 16)),
  ...(p[4] === PDU.L1_CSNP || p[4] === PDU.L2_CSNP ? { start: toHex(p.slice(17, 25)), end: toHex(p.slice(25, 33)) } : {}),
});

// --- frames -------------------------------------------------------------------

/** isis_ethertype: the 802.3 length, or 0x8870 (jumbo LLC) above 1535 bytes. */
export const llcPayload = (pdu: number[]) => {
  const payload = [...LLC, ...pdu];
  return { payload, typeCode: payload.length > 0x5ff ? 0x8870 : payload.length };
};

/** The PDU of a received frame, cut to its own length (an 802.3 frame may be padded). */
export function isisPdu(f: Frame): number[] | undefined {
  const b = f.rawL3;
  if (!b || f.ipv4 || f.ipv6 || f.arp || b[0] !== 0xfe || b[1] !== 0xfe || b[2] !== 0x03 || b[3] !== 0x83) return undefined;
  const type = b[7] & 0x1f;
  const hdr = HDR_LEN[type];
  if (!hdr || b.length < 3 + hdr) return undefined;
  const at = type === PDU.L1_IIH || type === PDU.L2_IIH || type === PDU.P2P_IIH ? 17 : 8;
  return b.slice(3, 3 + rd16(b, 3 + at));
}
export const headerLength = (pdu: number[]) => HDR_LEN[pdu[4]];

const PDU_TEXT: Record<number, string> = { 15: "L1 Lan IIH", 16: "L2 Lan IIH", 17: "p2p IIH", 18: "L1 LSP", 20: "L2 LSP", 24: "L1 CSNP", 25: "L2 CSNP", 26: "L1 PSNP", 27: "L2 PSNP" };
export const pduText = (type: number) => PDU_TEXT[type] ?? `unknown PDU-Type ${type}`;

/** tcpdump print-isoclns.c, the one-line form: "IS-IS, L1 Lan IIH, src-id 0000.0000.0001, lan-id …, prio 64, length 1497". */
export function describeIsis(f: Frame, verbose: boolean): string | undefined {
  const p = isisPdu(f);
  if (!p) return undefined;
  const type = p[4];
  let s = `IS-IS, ${pduText(type)}`;
  if (type === PDU.L1_IIH || type === PDU.L2_IIH) {
    const h = parseHello(p);
    s += `, src-id ${idText(h.sysid)}, lan-id ${idText(h.lanId!)}, prio ${h.priority}`;
  } else if (type === PDU.P2P_IIH) s += `, src-id ${idText(parseHello(p).sysid)}`;
  else if (isLsp(type)) {
    const h = parseLsp(p);
    s += `, lsp-id ${idText(h.id)}, seq 0x${h.seq.toString(16).padStart(8, "0")}, lifetime ${String(h.life).padStart(5)}s`;
  } else s += `, src-id ${idText(parseSnp(p).sysid)}${type <= PDU.L2_CSNP ? ".00" : ""}`;
  s += `, length ${p.length}`;
  if (!verbose) return s;
  const t = parseTlvs(p, headerLength(p));
  if (!t) return `${s} [|isis]`;
  const x: string[] = [];
  if (t.areas.length) x.push(`Area address(es): ${t.areas.map(areaText).join(", ")}`);
  if (t.hostname) x.push(`Hostname: ${t.hostname}`);
  if (t.lanNbrs.length) x.push(`IS Neighbor(s): ${t.lanNbrs.map(idText).join(", ")}`);
  if (t.threeWay) x.push(`Point-to-point Adjacency State: ${["Up", "Initializing", "Down"][t.threeWay.state] ?? t.threeWay.state}`);
  if (t.ips.length) x.push(`IPv4 Interface address(es): ${t.ips.join(", ")}`);
  for (const r of [...t.isReach, ...t.extIs]) x.push(`IS neighbor: ${idText(r.id)}, metric ${r.metric}`);
  for (const r of [...t.ipInt, ...t.ipExt, ...t.extIp]) x.push(`IPv4 prefix: ${r.dest}/${r.prefix}, metric ${r.metric}`);
  for (const e of t.entries) x.push(`lsp-id ${idText(e.id)}, seq 0x${e.seq.toString(16).padStart(8, "0")}, lifetime ${e.life}s, chksum 0x${e.checksum.toString(16).padStart(4, "0")}`);
  if (t.padding) x.push(`Padding: ${t.padding} bytes`);
  return [s, ...x.map((l) => `\t    ${l}`)].join("\n");
}
