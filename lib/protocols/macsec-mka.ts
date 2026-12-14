/**
 * MKPDUs (IEEE 802.1X-2010 §11.11) as sonic-wpa-supplicant builds and reads them
 * (src/wpasupplicant/sonic-wpa-supplicant/src/pae/ieee802_1x_kay.c, _kay_i.h,
 * _key.c): EAPOL version 3 (docker-macsec wpa_supplicant.conf eapol_version=3),
 * packet type 5, MKA version 1, the ICV over the whole frame from the destination
 * MAC on, the SAK wrapped with the KEK.
 */
import { aesCmac, aesUnwrap, aesWrap } from "./macsec-crypto";
import { CipherSuite, fromHex, toHex } from "./macsec";

export const PAE_GROUP_MAC = "01:80:C2:00:00:03";
const EAPOL_VERSION = 3;
const EAPOL_TYPE_MKA = 5;
const MKA_VERSION = 1;
const ALGO_AGILITY = [0x00, 0x80, 0xc2, 0x01];
const ICV_LEN = 16;
const SET = { LIVE: 1, POTENTIAL: 2, SAK_USE: 3, DIST_SAK: 4 } as const;

/** Cipher suite reference numbers (src/common/ieee802_1x_defs.h). */
const SUITE_ID: Record<CipherSuite, string> = {
  "GCM-AES-128": "0080020001000001",
  "GCM-AES-256": "0080c20001000002",
  "GCM-AES-XPN-128": "0080c20001000003",
  "GCM-AES-XPN-256": "0080c20001000004",
};

/** KDF of IEEE 802.1X §6.2.1 with AES-CMAC (ieee802_1x_key.c aes_kdf). */
function kdf(key: number[], label: string, context: number[], bytes: number): number[] {
  const out: number[] = [];
  const bits = bytes * 8;
  for (let i = 1; out.length < bytes; i++) out.push(...aesCmac(key, [i, ...Array.from(label, (c) => c.charCodeAt(0)), 0, ...context, bits >> 8, bits & 0xff]));
  return out.slice(0, bytes);
}

/** KEK and ICK: the context is the first 16 bytes of the CKN, zero-filled. */
export function deriveKeys(cak: number[], ckn: number[]): { kek: number[]; ick: number[] } {
  const id = Array.from({ length: 16 }, (_, i) => ckn[i] ?? 0);
  return { kek: kdf(cak, "IEEE8021 KEK", id, cak.length), ick: kdf(cak, "IEEE8021 ICK", id, cak.length) };
}

/** A new SAK from the key server's random number, the members' identifiers and the key number. */
export function deriveSak(cak: number[], nonce: number[], members: string[], kn: number): number[] {
  return kdf(cak, "IEEE8021 SAK", [...nonce, ...members.flatMap(fromHex), ...u32(kn)], nonce.length);
}

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const rd32 = (b: number[], o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** One key of the SAK-use set: KI, AN, lowest acceptable PN, in use for tx / rx. */
export interface KeyUse {
  mi: string;
  kn: number;
  an: number;
  lpn: number;
  tx: boolean;
  rx: boolean;
}

export interface Mkpdu {
  priority: number;
  keyServer: boolean;
  sci: string;
  mi: string;
  mn: number;
  ckn: string;
  live: { mi: string; mn: number }[];
  potential: { mi: string; mn: number }[];
  sakUse?: { latest?: KeyUse; old?: KeyUse };
  distSak?: { an: number; confidentiality: boolean; kn: number; suite: CipherSuite; wrapped: number[] };
}

/** A parameter set header: type, one type-specific byte, 4 flag bits, 12-bit body length. */
const set = (b0: number, b1: number, flags: number, body: number[]) => [b0, b1, (flags << 4) | (body.length >> 8), body.length & 0xff, ...body, ...new Array((4 - (body.length % 4)) % 4).fill(0)];
const NO_KEY = new Array(20).fill(0);
const keyBytes = (k?: KeyUse) => (k ? [...fromHex(k.mi), ...u32(k.kn), ...u32(k.lpn % 2 ** 32)] : NO_KEY);

/** The payload after EtherType 0x888E, ICV included. `l2` = destination MAC, source MAC and EtherType: the ICV covers them. */
export function encodeMkpdu(p: Mkpdu, ick: number[], l2: number[]): number[] {
  const peers = (type: number, list: Mkpdu["live"]) => (list.length ? set(type, 0, 0, list.flatMap((x) => [...fromHex(x.mi), ...u32(x.mn)])) : []);
  const { sakUse: use, distSak: dist } = p;
  const body = [
    // Basic: key server, MACsec desired, capability 2 (integrity and confidentiality, offset 0).
    ...set(MKA_VERSION, p.priority, (p.keyServer ? 8 : 0) | 4 | 2, [...fromHex(p.sci), ...fromHex(p.mi), ...u32(p.mn), ...ALGO_AGILITY, ...fromHex(p.ckn)]),
    ...peers(SET.LIVE, p.live),
    ...peers(SET.POTENTIAL, p.potential),
  ];
  if (use) {
    const l = use.latest, o = use.old;
    const b = ((l?.an ?? 0) << 6) | (l?.tx ? 0x20 : 0) | (l?.rx ? 0x10 : 0) | ((o?.an ?? 0) << 2) | (o?.tx ? 2 : 0) | (o?.rx ? 1 : 0);
    body.push(...set(SET.SAK_USE, b, 0, [...keyBytes(l), ...keyBytes(o)]));
  }
  if (dist) {
    const suite = dist.suite === "GCM-AES-128" ? [] : fromHex(SUITE_ID[dist.suite]);
    body.push(...set(SET.DIST_SAK, (dist.an << 6) | (dist.confidentiality ? 0x10 : 0), 0, [...u32(dist.kn), ...suite, ...dist.wrapped]));
  }
  const pdu = [EAPOL_VERSION, EAPOL_TYPE_MKA, ...u16(body.length + ICV_LEN), ...body];
  return [...pdu, ...aesCmac(ick, [...l2, ...pdu])];
}

export function checkIcv(payload: number[], ick: number[], l2: number[]): boolean {
  const end = 4 + ((payload[2] << 8) | payload[3]);
  return toHex(aesCmac(ick, [...l2, ...payload.slice(0, end - ICV_LEN)])) === toHex(payload.slice(end - ICV_LEN, end));
}

/** EAPOL payload → MKPDU (undefined when it is not a well-formed one). The ICV is checked separately. */
export function decodeMkpdu(b: number[]): Mkpdu | undefined {
  const total = 4 + ((b[2] << 8) | b[3]);
  if (b[1] !== EAPOL_TYPE_MKA || total > b.length || total < 4 + 4 + 28 + ICV_LEN) return undefined;
  const len = (o: number) => ((b[o + 2] & 0x0f) << 8) | b[o + 3];
  const basic = len(4);
  if (basic < 28 || 8 + basic + ICV_LEN > total) return undefined;
  const p: Mkpdu = {
    priority: b[5],
    keyServer: !!(b[6] & 0x80),
    sci: toHex(b.slice(8, 16)),
    mi: toHex(b.slice(16, 28)),
    mn: rd32(b, 28),
    ckn: toHex(b.slice(36, 8 + basic)),
    live: [],
    potential: [],
  };
  const key = (o: number, flags: number): KeyUse | undefined => {
    const k = { mi: toHex(b.slice(o, o + 12)), kn: rd32(b, o + 12), lpn: rd32(b, o + 16), an: flags >> 2, tx: !!(flags & 2), rx: !!(flags & 1) };
    return k.kn ? k : undefined;
  };
  for (let o = 8 + ((basic + 3) & ~3); o + 4 <= total - ICV_LEN; o += 4 + ((len(o) + 3) & ~3)) {
    const n = len(o);
    const at = o + 4;
    if (at + n > total - ICV_LEN) return undefined;
    if (b[o] === SET.LIVE || b[o] === SET.POTENTIAL) {
      for (let i = at; i + 16 <= at + n; i += 16) p[b[o] === SET.LIVE ? "live" : "potential"].push({ mi: toHex(b.slice(i, i + 12)), mn: rd32(b, i + 12) });
    } else if (b[o] === SET.SAK_USE && n >= 40) {
      p.sakUse = { latest: key(at, b[o + 1] >> 4), old: key(at + 20, b[o + 1] & 0x0f) };
    } else if (b[o] === SET.DIST_SAK && n >= 28) {
      const id = n === 28 ? SUITE_ID["GCM-AES-128"] : toHex(b.slice(at + 4, at + 12));
      const suite = (Object.keys(SUITE_ID) as CipherSuite[]).find((s) => SUITE_ID[s] === id);
      if (!suite) return undefined;
      p.distSak = { an: b[o + 1] >> 6, confidentiality: !!(b[o + 1] & 0x30), kn: rd32(b, at), suite, wrapped: b.slice(at + (n === 28 ? 4 : 12), at + n) };
    }
  }
  return p;
}

export const wrapSak = (kek: number[], sak: number[]) => aesWrap(kek, sak);
export const unwrapSak = (kek: number[], wrapped: number[]) => aesUnwrap(kek, wrapped);
