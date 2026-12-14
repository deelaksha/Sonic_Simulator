/**
 * RADIUS packets (RFC 2865) as real bytes: User-Password hiding (§5.2),
 * CHAP-Password (§5.3), the Response Authenticator (§3) and the
 * Message-Authenticator (RFC 3579 §3.2, HMAC-MD5), which is put first.
 */
import { hmac, md5 } from "../snmp-crypto";

export const RADIUS_PORT = 1812;
export const CODE = { ACCESS_REQUEST: 1, ACCESS_ACCEPT: 2, ACCESS_REJECT: 3 } as const;
export const ATTR = {
  USER_NAME: 1, USER_PASSWORD: 2, CHAP_PASSWORD: 3, NAS_IP_ADDRESS: 4, NAS_PORT: 5, SERVICE_TYPE: 6, CALLING_STATION_ID: 31,
  NAS_IDENTIFIER: 32, CHAP_CHALLENGE: 60, NAS_PORT_TYPE: 61, MESSAGE_AUTHENTICATOR: 80,
  /** RFC 5607 Management-Privilege-Level. */
  MGMT_PRIVILEGE_LEVEL: 136,
} as const;
const HEADER = 20;

export interface RadiusAttr { type: number; value: number[] }
export interface RadiusPacket { code: number; id: number; authenticator: number[]; attrs: RadiusAttr[] }

export const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));
export const int32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

function pack(p: RadiusPacket): number[] {
  const attrs = p.attrs.flatMap((a) => [a.type, a.value.length + 2, ...a.value]);
  const n = HEADER + attrs.length;
  return [p.code, p.id, n >> 8, n & 0xff, ...p.authenticator, ...attrs];
}

/** Add the Message-Authenticator in front; it covers the packet with the Request Authenticator in the header. */
function signed(p: RadiusPacket, requestAuth: number[], secret: string): RadiusPacket {
  const zero = { type: ATTR.MESSAGE_AUTHENTICATOR as number, value: new Array<number>(16).fill(0) };
  const value = hmac(md5, utf8(secret), pack({ ...p, authenticator: requestAuth, attrs: [zero, ...p.attrs] }));
  return { ...p, attrs: [{ ...zero, value }, ...p.attrs] };
}

export const encodeAccessRequest = (p: RadiusPacket, secret: string): number[] => pack(signed(p, p.authenticator, secret));

/** Response Authenticator = MD5(Code + ID + Length + Request Authenticator + Attributes + Secret). */
export function encodeResponse(code: number, request: RadiusPacket, attrs: RadiusAttr[], secret: string): number[] {
  const p = signed({ code, id: request.id, authenticator: request.authenticator, attrs }, request.authenticator, secret);
  return pack({ ...p, authenticator: md5([...pack(p), ...utf8(secret)]) });
}

export function decodeRadius(b: number[]): RadiusPacket | null {
  const n = (b[2] << 8) | b[3];
  if (b.length < HEADER || n < HEADER || n > b.length) return null;
  const attrs: RadiusAttr[] = [];
  for (let i = HEADER; i < n; i += b[i + 1]) {
    if (i + 2 > n || b[i + 1] < 2 || i + b[i + 1] > n) return null;
    attrs.push({ type: b[i], value: b.slice(i + 2, i + b[i + 1]) });
  }
  return { code: b[0], id: b[1], authenticator: b.slice(4, HEADER), attrs };
}

export const attr = (p: RadiusPacket, type: number): number[] | undefined => p.attrs.find((a) => a.type === type)?.value;
const same = (a: number[] | undefined, b: number[]) => !!a && a.length === b.length && a.every((x, i) => x === b[i]);

export function messageAuthenticatorOk(p: RadiusPacket, requestAuth: number[], secret: string): boolean {
  const zeroed = p.attrs.map((a) => (a.type === ATTR.MESSAGE_AUTHENTICATOR ? { ...a, value: new Array<number>(16).fill(0) } : a));
  return same(attr(p, ATTR.MESSAGE_AUTHENTICATOR), hmac(md5, utf8(secret), pack({ ...p, authenticator: requestAuth, attrs: zeroed })));
}

export function responseOk(p: RadiusPacket, requestAuth: number[], secret: string): boolean {
  return same(p.authenticator, md5([...pack({ ...p, authenticator: requestAuth }), ...utf8(secret)])) && messageAuthenticatorOk(p, requestAuth, secret);
}

/** User-Password: 16-byte blocks XOR MD5(secret + previous block), the first one with the Request Authenticator. */
export function hidePassword(password: string, requestAuth: number[], secret: string): number[] {
  const clear = utf8(password);
  while (clear.length % 16 || !clear.length) clear.push(0);
  const out: number[] = [];
  for (let i = 0; i < clear.length; i += 16) {
    const pad = md5([...utf8(secret), ...(i ? out.slice(i - 16, i) : requestAuth)]);
    for (let k = 0; k < 16; k++) out.push(clear[i + k] ^ pad[k]);
  }
  return out;
}

export function revealPassword(hidden: number[], requestAuth: number[], secret: string): string {
  const out: number[] = [];
  for (let i = 0; i < hidden.length; i += 16) {
    const pad = md5([...utf8(secret), ...(i ? hidden.slice(i - 16, i) : requestAuth)]);
    for (let k = 0; k < 16 && i + k < hidden.length; k++) out.push(hidden[i + k] ^ pad[k]);
  }
  while (out[out.length - 1] === 0) out.pop();
  return new TextDecoder().decode(new Uint8Array(out));
}

/** CHAP-Password: the CHAP id and MD5(id + password + challenge). */
export const chapPassword = (id: number, password: string, challenge: number[]): number[] => [id, ...md5([id, ...utf8(password), ...challenge])];
