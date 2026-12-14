/**
 * MACsec: configuration, the SecTAG and the SecY (the part of the chip that
 * protects and checks every frame of a port). The key agreement that gives it its
 * keys is ./macsec-daemon.ts.
 *
 * Sources (sonic-buildimage):
 *   dockers/docker-macsec/cli/config/plugins/macsec.py   MACSEC_PROFILE rows, PORT.macsec
 *   src/sonic-swss/cfgmgr/macsecmgr.cpp                  CAK decoding, profile → wpa_supplicant
 *       settings; macsec_policy=1 "must secure": without a key the port passes EAPOL only
 *   src/sonic-swss/orchagent/macsecorch.cpp              SecY objects and the counters polled
 *   src/sonic-sairedis/vslib/MACsecFilter.cpp            "Drop all non-EAPOL packets if
 *       macsec device haven't been enable"
 *   IEEE 802.1AE-2018 §9 (SecTAG), §14 (GCM-AES: AAD and IV)
 *
 * Where the simulator protects a frame: at the port's MAC, as the ASIC does. Port
 * captures (tcpdump on SONiC runs on the hostif, inside of the MACsec block), ACLs,
 * sFlow and forwarding see the clear frame; the cable (FRAME_SENT) carries the
 * protected one, 32 bytes longer (24 without SCI). The port MTU applies to the
 * clear frame: portsorch adds MAX_MACSEC_SECTAG_SIZE (32) to the hardware MTU.
 */
import { Device, isSwitch } from "../models/device";
import { NetInterface } from "../models/interface";
import { Frame, cloneFrame } from "../models/packet";
import { featureState, peekFeatureState } from "../models/feature-state";
import { normalizeMac } from "../models/mac";
import { SimContext } from "../engine/context";
import { frameToBytes } from "../sflow/wire";
import { bytesToFrame } from "../packetgen/frame";
import { registerDataPlaneHook } from "../control/hooks";
import { Aes, gcmDecrypt, gcmEncrypt } from "./macsec-crypto";

export const MACSEC_ETHERTYPE = 0x88e5;
export const EAPOL_ETHERTYPE = 0x888e;
const ICV_LEN = 16;

export const CIPHER_SUITES = ["GCM-AES-128", "GCM-AES-256", "GCM-AES-XPN-128", "GCM-AES-XPN-256"] as const;
export type CipherSuite = (typeof CIPHER_SUITES)[number];
export const isXpn = (c: string) => c.includes("XPN");

/** One MACSEC_PROFILE row, exactly as `config macsec profile add` writes it. */
export type MacsecProfile = Record<string, string>;

/** features["macsec"]: MACSEC_PROFILE and the `macsec` field of PORT. */
export interface MacsecConfig {
  profiles: Record<string, MacsecProfile>;
  ports: Record<string, string>;
}

export function macsecConfig(device: Device): MacsecConfig {
  return featureState<MacsecConfig>(device, "macsec", () => ({ profiles: {}, ports: {} }));
}

export function peekMacsec(device: Device): MacsecConfig | undefined {
  return peekFeatureState<MacsecConfig>(device, "macsec");
}

// --- runtime (wpa_supplicant + SecY), features["macsec-rt"] ------------------------

/** A SAK and who made it (KI = the key server's MI + key number). */
export interface Sak {
  mi: string;
  kn: number;
  an: number;
  key: string;
  /** XPN only: 12 bytes. */
  salt: string;
  rx: boolean;
  tx: boolean;
}

export interface TxSa {
  sak: string;
  salt: string;
  ssci: number;
  nextPn: number;
  pktsEncrypted: number;
  pktsProtected: number;
  octetsEncrypted: number;
  octetsProtected: number;
}

export interface RxSa {
  sak: string;
  salt: string;
  ssci: number;
  /** Highest accepted PN + 1. */
  nextPn: number;
  lowestPn: number;
  ok: number;
  delayed: number;
  late: number;
  notValid: number;
  octetsEncrypted: number;
  octetsProtected: number;
}

export interface MacsecPeer {
  mi: string;
  mn: number;
  /** 16 hex digits: MAC + port identifier. */
  sci: string;
  priority: number;
  keyServer: boolean;
  live: boolean;
  expire: number;
  /** It has told us (SAK-use) that it receives with the current SAK. */
  sakUsed: boolean;
}

export interface MacsecPort {
  profile: string;
  /** The profile as it was when the port was enabled: later edits are not applied to a running session. */
  cfg: MacsecProfile;
  cipher: CipherSuite;
  mi: string;
  mn: number;
  nextHello: number;
  peer?: MacsecPeer;
  keyServer: boolean;
  /** Key server: next key number and AN, when the last key was distributed, and whether it still is. */
  kn: number;
  an: number;
  distAt?: number;
  newSak: boolean;
  distributing: boolean;
  /** Latest and old key of the 802.1X CP state machine. */
  latest?: Sak;
  old?: Sak;
  retireAt?: number;
  /** AN frames are sent with; undefined = the port is not secured and passes EAPOL only. */
  encodingAn?: number;
  txSa: Record<string, TxSa>;
  rxSa: Record<string, RxSa>;
  /** Why MKPDUs that arrive are ignored. */
  rejected?: "icv" | "ckn";
}

export interface MacsecRuntime {
  ports: Record<string, MacsecPort>;
}

export function macsecRuntime(device: Device): MacsecRuntime {
  return featureState<MacsecRuntime>(device, "macsec-rt", () => ({ ports: {} }));
}

export function peekMacsecRuntime(device: Device): MacsecRuntime | undefined {
  return peekFeatureState<MacsecRuntime>(device, "macsec-rt");
}

// --- helpers ------------------------------------------------------------------------

export const toHex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (s: string) => (s.match(/../g) ?? []).map((h) => parseInt(h, 16));
const be = (n: number, bytes: number) => Array.from({ length: bytes }, (_, i) => Math.floor(n / 2 ** (8 * (bytes - 1 - i))) % 256);
const num = (b: ArrayLike<number>) => Array.from(b).reduce((n, x) => n * 256 + x, 0);

/** Secure Channel Identifier: the port's MAC and port identifier 1. */
export const sciOf = (iface: NetInterface) => `${normalizeMac(iface.mac).replace(/:/g, "").toLowerCase()}0001`;

/** macsecmgr.cpp decodeKey(): CONFIG_DB holds the CAK in Cisco type-7 form. */
const TYPE7_SALT = "dsfd;kfoA,.iyewrkldJKDHSUBsgvca69834ncxv9873254k;fg87";

export function decodeCak(encoded: string): number[] {
  const start = parseInt(encoded.slice(0, 2), 10);
  const text = fromHex(encoded.slice(2)).map((b, i) => b ^ TYPE7_SALT.charCodeAt((start + i) % TYPE7_SALT.length));
  return fromHex(String.fromCharCode(...text));
}

/** The reverse, for labs and tests: a hex CAK as `--primary_cak` wants it. */
export function encodeCak(cakHex: string, salt = 23): string {
  return String(salt).padStart(2, "0") + toHex(Array.from(cakHex, (c, i) => c.charCodeAt(0) ^ TYPE7_SALT.charCodeAt((salt + i) % TYPE7_SALT.length)));
}

export const encrypts = (p: MacsecPort) => p.cfg.policy !== "integrity_only";
export const replayWindow = (p: MacsecPort): number | undefined => (p.cfg.enable_replay_protect === "true" ? Number(p.cfg.replay_window ?? 0) : undefined);

// --- SecTAG -------------------------------------------------------------------------

export interface SecTag {
  an: number;
  encrypted: boolean;
  shortLength: number;
  pn: number;
  sci?: string;
  data: number[];
  icv: number[];
}

/** Everything after EtherType 0x88E5 (IEEE 802.1AE §9.3: TCI/AN, SL, PN, optional SCI). */
export function parseSecTag(raw: number[]): SecTag | undefined {
  const sc = !!(raw[0] & 0x20);
  const head = sc ? 14 : 6;
  if (raw.length < head + ICV_LEN || raw[0] & 0x80) return undefined;
  const sl = raw[1] & 0x3f;
  const end = sl ? head + sl : raw.length - ICV_LEN; // SL names the length of short data, so padding after the ICV is ignored
  return {
    an: raw[0] & 3,
    encrypted: !!(raw[0] & 0x08),
    shortLength: sl,
    pn: num(raw.slice(2, 6)),
    sci: sc ? toHex(raw.slice(6, 14)) : undefined,
    data: raw.slice(head, end),
    icv: raw.slice(end, end + ICV_LEN),
  };
}

/** GCM IV: SCI + PN, or (SSCI + 64-bit PN) XOR salt with extended packet numbers (§14.5, §14.7). */
function ivOf(sci: string, pn: number, sa: { ssci: number; salt: string }, xpn: boolean): number[] {
  if (!xpn) return [...fromHex(sci), ...be(pn, 4)];
  const salt = fromHex(sa.salt);
  return [...be(sa.ssci, 4), ...be(pn, 8)].map((b, i) => b ^ salt[i]);
}

const macBytes = (f: Frame) => Array.from(frameToBytes(f).slice(0, 12));

/** The clear frames of protected ones still in flight, so that a frame's typed payload survives the cable. */
const CLEAR = new WeakMap<number[], Frame>();

function protect(p: MacsecPort, iface: NetInterface, frame: Frame): Frame {
  const sa = p.txSa[p.encodingAn!];
  const pn = sa.nextPn++;
  const encrypt = encrypts(p);
  const sci = sciOf(iface);
  const withSci = p.cfg.send_sci !== "false";
  const data = Array.from(frameToBytes(frame).slice(12)); // original EtherType (or 802.1Q tag) onward
  const tag = [(withSci ? 0x20 : 0) | (encrypt ? 0x0c : 0) | p.encodingAn!, data.length < 48 ? data.length : 0, ...be(pn % 2 ** 32, 4), ...(withSci ? fromHex(sci) : [])];
  const head = [...macBytes(frame), MACSEC_ETHERTYPE >> 8, MACSEC_ETHERTYPE & 0xff, ...tag];
  const iv = ivOf(sci, pn, sa, isXpn(p.cipher));
  const aes = new Aes(fromHex(sa.sak));
  const g = encrypt ? gcmEncrypt(aes, iv, head, data) : gcmEncrypt(aes, iv, [...head, ...data], []);
  const rawL3 = [...tag, ...(encrypt ? g.cipher : data), ...g.tag];
  if (encrypt) {
    sa.pktsEncrypted += 1;
    sa.octetsEncrypted += data.length;
  } else {
    sa.pktsProtected += 1;
    sa.octetsProtected += data.length;
  }
  CLEAR.set(rawL3, frame);
  return {
    id: frame.id,
    ethernet: { srcMac: frame.ethernet.srcMac, dstMac: frame.ethernet.dstMac, etherType: "Other", typeCode: MACSEC_ETHERTYPE },
    rawL3,
    meta: { ...frame.meta, sizeBytes: frame.meta.sizeBytes + 2 + tag.length + ICV_LEN, summary: `MACsec ${encrypt ? "encrypted" : "integrity only"}, AN ${p.encodingAn}, PN ${pn}, ${data.length} bytes` },
  };
}

function why(p: MacsecPort): string {
  if (p.rejected === "icv") return "the peer's MKPDUs fail the ICV check: another CAK";
  if (p.rejected === "ckn") return "the peer's MKPDUs name another CKN";
  return p.peer ? "key agreement in progress" : "no MKA peer heard";
}

/** The session of a port MACsec runs on, if the port is up. */
function secy(device: Device, iface: NetInterface): MacsecPort | undefined {
  return isSwitch(device.type) && iface.operState === "up" ? peekMacsecRuntime(device)?.ports[iface.name] : undefined;
}

const isEapol = (f: Frame) => f.ethernet.etherType === "Other" && f.ethernet.typeCode === EAPOL_ETHERTYPE;

function egress(ctx: SimContext, device: Device, iface: NetInterface, frame: Frame): Frame | string | undefined {
  const p = secy(device, iface);
  if (!p || isEapol(frame)) return undefined;
  if (p.encodingAn === undefined) return `MACsec port is not secured (${why(p)}) — frame not sent`;
  const wire = protect(p, iface, frame);
  ctx.emit({
    type: "MACSEC_PROTECT",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: iface.id,
    interfaceName: iface.name,
    message: `${device.name} ${iface.name}: ${frame.meta.summary} → ${wire.meta.summary}`,
    osiLayers: [2],
    frame,
  });
  return wire;
}

function ingress(ctx: SimContext, device: Device, iface: NetInterface, frame: Frame): Frame | string | undefined {
  const p = secy(device, iface);
  if (!p || isEapol(frame)) return undefined;
  if (p.encodingAn === undefined) return `MACsec port is not secured (${why(p)}) — frame not accepted`;
  if (frame.ethernet.typeCode !== MACSEC_ETHERTYPE || !frame.rawL3) return "frame without a SecTAG on a MACsec port — frame dropped";
  const t = parseSecTag(frame.rawL3);
  const sa = t && (t.sci === undefined || t.sci === p.peer?.sci) ? p.rxSa[t.an] : undefined;
  if (!t || !sa) return t ? `MACsec: no receive SA for SCI ${t.sci ?? p.peer?.sci} AN ${t.an} — frame dropped` : "MACsec: malformed SecTAG — frame dropped";

  const xpn = isXpn(p.cipher);
  // Extended packet numbers: the frame carries the low 32 bits (802.1AE §10.6.2).
  let pn = t.pn;
  if (xpn) {
    const high = Math.floor(sa.lowestPn / 2 ** 32);
    pn += (pn < sa.lowestPn % 2 ** 32 && sa.lowestPn % 2 ** 32 >= 2 ** 31 && pn < 2 ** 31 ? high + 1 : high) * 2 ** 32;
  }
  const win = replayWindow(p);
  if (win !== undefined && pn < sa.lowestPn) {
    sa.late += 1;
    return `MACsec: replayed or late packet number ${pn} (lowest acceptable ${sa.lowestPn}) — frame dropped`;
  }
  const head = [...macBytes(frame), MACSEC_ETHERTYPE >> 8, MACSEC_ETHERTYPE & 0xff, ...frame.rawL3.slice(0, t.sci ? 14 : 6)];
  const iv = ivOf(p.peer!.sci, pn, sa, xpn);
  const aes = new Aes(fromHex(sa.sak));
  const data = t.encrypted ? gcmDecrypt(aes, iv, head, t.data, t.icv) : gcmDecrypt(aes, iv, [...head, ...t.data], [], t.icv) && t.data;
  if (!data) {
    sa.notValid += 1;
    return `MACsec: ICV check failed (AN ${t.an}, PN ${pn}) — frame dropped`;
  }
  if (pn < sa.lowestPn) sa.delayed += 1;
  else sa.ok += 1;
  if (t.encrypted) sa.octetsEncrypted += data.length;
  else sa.octetsProtected += data.length;
  sa.nextPn = Math.max(sa.nextPn, pn + 1);
  sa.lowestPn = Math.max(sa.lowestPn, sa.nextPn - (win ?? 0));

  const sent = CLEAR.get(frame.rawL3);
  const same = sent && toHex(frameToBytes(sent).slice(12)) === toHex(data);
  const clear = same ? cloneFrame(sent) : bytesToFrame(Uint8Array.from([...macBytes(frame), ...data]), "decrypted frame");
  clear.id = frame.id;
  clear.meta.packetId = frame.meta.packetId;
  ctx.emit({
    type: "MACSEC_VALIDATE",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: iface.id,
    interfaceName: iface.name,
    message: `${device.name} ${iface.name}: ${frame.meta.summary}: ICV valid${t.encrypted ? ", decrypted" : ""}`,
    osiLayers: [2],
    frame,
  });
  return clear;
}

registerDataPlaneHook({ id: "macsec", lineEgress: egress, lineIngress: ingress });
