/**
 * TACACS+ packets (RFC 8907) as real bytes: the 12-byte header, the body hidden
 * with the MD5 pseudo-pad of the shared key (§4.5), and the bodies of AUTHEN
 * START / REPLY / CONTINUE (§5), AUTHOR REQUEST / RESPONSE (§6) and ACCT
 * REQUEST / REPLY (§7). Decoders return null when the length fields do not add
 * up to the body, which is how both ends notice a wrong key.
 */
import { md5 } from "../snmp-crypto";

export const TACACS_PORT = 49;
export const TYPE = { AUTHEN: 1, AUTHOR: 2, ACCT: 3 } as const;
export const AUTHEN_TYPE = { ASCII: 1, PAP: 2, CHAP: 3 } as const;
export const AUTHEN_STATUS = { PASS: 1, FAIL: 2, GETPASS: 5, ERROR: 7 } as const;
export const AUTHOR_STATUS = { PASS_ADD: 1, PASS_REPL: 2, FAIL: 0x10, ERROR: 0x11 } as const;
export const ACCT_FLAG = { START: 2, STOP: 4 } as const;
export const ACCT_STATUS = { SUCCESS: 1, ERROR: 2 } as const;
const HEADER = 12;
const UNENCRYPTED = 0x01;

export interface TacacsPacket {
  version: number;
  type: number;
  seq: number;
  flags: number;
  session: number;
  /** Clear body. */
  body: number[];
}

const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));
export const toText = (b: number[]) => new TextDecoder().decode(new Uint8Array(b));
const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** body XOR pad, pad = MD5(session, key, version, seq) then MD5(session, key, version, seq, previous) … */
function obfuscate(p: TacacsPacket, key: string): number[] {
  const seed = [...u32(p.session), ...utf8(key), p.version, p.seq];
  const pad: number[] = [];
  for (let last: number[] = []; pad.length < p.body.length; pad.push(...last)) last = md5([...seed, ...last]);
  return p.body.map((b, i) => b ^ pad[i]);
}

/** No key: the body is sent in clear with TAC_PLUS_UNENCRYPTED_FLAG set. */
export function encodeTacacs(p: Omit<TacacsPacket, "flags">, key: string): number[] {
  const pkt = { ...p, flags: key ? 0 : UNENCRYPTED };
  return [p.version, p.type, p.seq, pkt.flags, ...u32(p.session), ...u32(p.body.length), ...(key ? obfuscate(pkt, key) : p.body)];
}

/** The first whole packet in a byte stream, its body un-hidden with `key`. */
export function decodeTacacs(b: number[], key: string): { packet: TacacsPacket; used: number } | null {
  if (b.length < HEADER) return null;
  const n = ((b[8] << 24) | (b[9] << 16) | (b[10] << 8) | b[11]) >>> 0;
  if (b.length < HEADER + n) return null;
  const p: TacacsPacket = { version: b[0], type: b[1], seq: b[2], flags: b[3], session: ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0, body: b.slice(HEADER, HEADER + n) };
  if (!(p.flags & UNENCRYPTED)) p.body = obfuscate(p, key);
  return { packet: p, used: HEADER + n };
}

/** Cut `body` from `at` into fields of the given lengths; null when they do not end exactly at its end. */
function cut(body: number[], at: number, lens: number[]): number[][] | null {
  if (body.length < at || at + lens.reduce((a, n) => a + n, 0) !== body.length) return null;
  return lens.map((n) => body.slice(at, (at += n)));
}

export interface AuthenStart { action: number; privLvl: number; authenType: number; service: number; user: string; port: string; remAddr: string; data: number[] }

export function encodeStart(s: AuthenStart): number[] {
  const [u, p, r] = [utf8(s.user), utf8(s.port), utf8(s.remAddr)];
  return [s.action, s.privLvl, s.authenType, s.service, u.length, p.length, r.length, s.data.length, ...u, ...p, ...r, ...s.data];
}

export function decodeStart(b: number[]): AuthenStart | null {
  const f = cut(b, 8, b.slice(4, 8));
  return f && { action: b[0], privLvl: b[1], authenType: b[2], service: b[3], user: toText(f[0]), port: toText(f[1]), remAddr: toText(f[2]), data: f[3] };
}

export const encodeReply = (status: number, message = "", noEcho = false): number[] => [status, noEcho ? 1 : 0, ...u16(utf8(message).length), 0, 0, ...utf8(message)];

export function decodeReply(b: number[]): { status: number; message: string } | null {
  const f = cut(b, 6, [(b[2] << 8) | b[3], (b[4] << 8) | b[5]]);
  return f && { status: b[0], message: toText(f[0]) };
}

export const encodeContinue = (userMsg: string): number[] => [...u16(utf8(userMsg).length), 0, 0, 0, ...utf8(userMsg)];

export function decodeContinue(b: number[]): string | null {
  const f = cut(b, 5, [(b[0] << 8) | b[1], (b[2] << 8) | b[3]]);
  return f && toText(f[0]);
}

export interface TacacsRequest { method: number; privLvl: number; authenType: number; service: number; user: string; port: string; remAddr: string; args: string[] }

/** AUTHOR REQUEST; with `acctFlags` an ACCT REQUEST, which has one leading flags byte more. */
export function encodeRequest(r: TacacsRequest, acctFlags?: number): number[] {
  const [u, p, a] = [utf8(r.user), utf8(r.port), utf8(r.remAddr)];
  const args = r.args.map((x) => utf8(x).slice(0, 255));
  return [...(acctFlags === undefined ? [] : [acctFlags]), r.method, r.privLvl, r.authenType, r.service, u.length, p.length, a.length, args.length, ...args.map((x) => x.length), ...u, ...p, ...a, ...args.flat()];
}

/** `b` without the ACCT flags byte. */
export function decodeRequest(b: number[]): TacacsRequest | null {
  const f = cut(b, 8 + b[7], [b[4], b[5], b[6], ...b.slice(8, 8 + b[7])]);
  return f && { method: b[0], privLvl: b[1], authenType: b[2], service: b[3], user: toText(f[0]), port: toText(f[1]), remAddr: toText(f[2]), args: f.slice(3).map(toText) };
}

export function encodeAuthorResponse(status: number, args: string[], message = ""): number[] {
  const a = args.map(utf8);
  return [status, a.length, ...u16(utf8(message).length), 0, 0, ...a.map((x) => x.length), ...utf8(message), ...a.flat()];
}

export function decodeAuthorResponse(b: number[]): { status: number; args: string[]; message: string } | null {
  const f = cut(b, 6 + b[1], [(b[2] << 8) | b[3], (b[4] << 8) | b[5], ...b.slice(6, 6 + b[1])]);
  return f && { status: b[0], message: toText(f[0]), args: f.slice(2).map(toText) };
}

export const encodeAcctReply = (status: number, message = ""): number[] => [...u16(utf8(message).length), 0, 0, status, ...utf8(message)];

export function decodeAcctReply(b: number[]): { status: number } | null {
  return cut(b, 5, [(b[0] << 8) | b[1], (b[2] << 8) | b[3]]) && { status: b[4] };
}
