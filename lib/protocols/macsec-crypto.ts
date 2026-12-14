/**
 * The cryptography MACsec needs, in plain TypeScript (no Node or WebCrypto, so it
 * runs synchronously in the browser simulation):
 *   AES-128/256 block cipher   FIPS 197 (S-box shared with ./snmp-crypto.ts)
 *   AES-CMAC                   RFC 4493 / NIST SP 800-38B: MKA's ICV and key derivation
 *   AES key wrap               RFC 3394: the SAK inside an MKPDU
 *   AES-GCM                    NIST SP 800-38D: the protected frames
 * Verified against the published vectors in tests/macsec.test.ts.
 */
import { SBOX, xtime } from "./snmp-crypto";

type Bytes = ArrayLike<number>;

const INV_SBOX = SBOX.reduce<number[]>((t, v, i) => ((t[v] = i), t), []);
const mul = (a: number, b: number): number => {
  let r = 0;
  for (let x = a, y = b; y; x = xtime(x), y >>= 1) if (y & 1) r ^= x;
  return r;
};

/** Round keys (16 bytes per round), FIPS 197 §5.2. */
function expandKey(key: Bytes): Uint8Array {
  const nk = key.length / 4;
  if (nk !== 4 && nk !== 8) throw new Error(`AES key must be 16 or 32 bytes, got ${key.length}`);
  const words = 4 * (nk + 7);
  const w = new Uint8Array(words * 4);
  w.set(key);
  let rcon = 1;
  for (let i = nk; i < words; i++) {
    let t = [w[4 * i - 4], w[4 * i - 3], w[4 * i - 2], w[4 * i - 1]];
    if (i % nk === 0) {
      t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
      rcon = xtime(rcon);
    } else if (nk === 8 && i % nk === 4) t = t.map((b) => SBOX[b]);
    for (let j = 0; j < 4; j++) w[4 * i + j] = w[4 * (i - nk) + j] ^ t[j];
  }
  return w;
}

export class Aes {
  private readonly w: Uint8Array;
  private readonly rounds: number;

  constructor(key: Bytes) {
    this.w = expandKey(key);
    this.rounds = this.w.length / 16 - 1;
  }

  encrypt(block: Bytes): Uint8Array {
    const { w, rounds } = this;
    let s = Uint8Array.from({ length: 16 }, (_, i) => block[i] ^ w[i]);
    for (let r = 1; r <= rounds; r++) {
      const t = new Uint8Array(16);
      for (let c = 0; c < 16; c += 4) {
        // SubBytes + ShiftRows picked per column, then MixColumns.
        const a = SBOX[s[c]], b = SBOX[s[(c + 5) & 15]], d = SBOX[s[(c + 10) & 15]], e = SBOX[s[(c + 15) & 15]];
        const all = r === rounds ? 0 : a ^ b ^ d ^ e;
        const mix = (x: number, y: number) => (r === rounds ? x : x ^ all ^ xtime(x ^ y));
        t[c] = mix(a, b) ^ w[16 * r + c];
        t[c + 1] = mix(b, d) ^ w[16 * r + c + 1];
        t[c + 2] = mix(d, e) ^ w[16 * r + c + 2];
        t[c + 3] = mix(e, a) ^ w[16 * r + c + 3];
      }
      s = t;
    }
    return s;
  }

  decrypt(block: Bytes): Uint8Array {
    const { w, rounds } = this;
    let s = Uint8Array.from(block);
    for (let r = rounds; r >= 1; r--) {
      for (let i = 0; i < 16; i++) s[i] ^= w[16 * r + i];
      if (r < rounds) {
        const m = new Uint8Array(16);
        for (let c = 0; c < 16; c += 4) {
          for (let i = 0; i < 4; i++) m[c + i] = mul(s[c + i], 14) ^ mul(s[c + ((i + 1) & 3)], 11) ^ mul(s[c + ((i + 2) & 3)], 13) ^ mul(s[c + ((i + 3) & 3)], 9);
        }
        s = m;
      }
      const t = new Uint8Array(16);
      for (let i = 0; i < 16; i++) t[(i + 4 * (i & 3)) & 15] = INV_SBOX[s[i]];
      s = t;
    }
    for (let i = 0; i < 16; i++) s[i] ^= w[i];
    return s;
  }
}

/** Left shift by one bit in GF(2^128), RFC 4493 §2.3 (subkeys K1 and K2). */
function dbl(b: Uint8Array): Uint8Array {
  const out = b.map((x, i) => (x << 1) | ((b[i + 1] ?? 0) >> 7));
  if (b[0] & 0x80) out[15] ^= 0x87;
  return out;
}

/** AES-CMAC (RFC 4493; SP 800-38B for 256-bit keys). */
export function aesCmac(key: Bytes, data: Bytes): number[] {
  const aes = new Aes(key);
  const k1 = dbl(aes.encrypt(new Uint8Array(16)));
  const n = Math.max(1, Math.ceil(data.length / 16));
  const whole = data.length === n * 16;
  const last = whole ? k1 : dbl(k1);
  let x: Uint8Array = new Uint8Array(16);
  for (let i = 0; i < n; i++) {
    const y = new Uint8Array(16);
    for (let j = 0; j < 16; j++) {
      const at = 16 * i + j;
      y[j] = x[j] ^ (at < data.length ? data[at] : at === data.length ? 0x80 : 0) ^ (i === n - 1 ? last[j] : 0);
    }
    x = aes.encrypt(y);
  }
  return Array.from(x);
}

const KW_IV = 0xa6;

/** AES key wrap (RFC 3394 §2.2.1). */
export function aesWrap(kek: Bytes, plain: Bytes): number[] {
  const aes = new Aes(kek);
  const n = plain.length / 8;
  let a: number[] = new Array(8).fill(KW_IV);
  const r = Array.from({ length: n }, (_, i) => Array.from({ length: 8 }, (__, j) => plain[8 * i + j]));
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const b = Array.from(aes.encrypt([...a, ...r[i]]));
      a = b.slice(0, 8);
      a[7] ^= n * j + i + 1; // at most 6 * 4 steps here, so the counter fits in one byte
      r[i] = b.slice(8);
    }
  }
  return [...a, ...r.flat()];
}

/** AES key unwrap (RFC 3394 §2.2.2); undefined when the integrity check fails. */
export function aesUnwrap(kek: Bytes, wrapped: Bytes): number[] | undefined {
  const aes = new Aes(kek);
  const n = wrapped.length / 8 - 1;
  let a = Array.from({ length: 8 }, (_, j) => wrapped[j]);
  const r = Array.from({ length: n }, (_, i) => Array.from({ length: 8 }, (__, j) => wrapped[8 * (i + 1) + j]));
  for (let j = 5; j >= 0; j--) {
    for (let i = n - 1; i >= 0; i--) {
      a[7] ^= n * j + i + 1;
      const b = Array.from(aes.decrypt([...a, ...r[i]]));
      a = b.slice(0, 8);
      r[i] = b.slice(8);
    }
  }
  return a.every((x) => x === KW_IV) ? r.flat() : undefined;
}

/** GHASH (SP 800-38D §6.4) over aad and ciphertext, each padded to whole blocks, then their bit lengths. */
function ghash(h: Uint8Array, aad: Bytes, text: Bytes): Uint32Array {
  const word = (b: Bytes, o: number) => (((b[o] ?? 0) << 24) | ((b[o + 1] ?? 0) << 16) | ((b[o + 2] ?? 0) << 8) | (b[o + 3] ?? 0)) >>> 0;
  const [h0, h1, h2, h3] = [0, 4, 8, 12].map((o) => word(h, o));
  const y = new Uint32Array(4);
  const block = (a: number, b: number, c: number, d: number) => {
    y[0] ^= a;
    y[1] ^= b;
    y[2] ^= c;
    y[3] ^= d;
    let z0 = 0, z1 = 0, z2 = 0, z3 = 0;
    let v0 = h0, v1 = h1, v2 = h2, v3 = h3;
    for (let i = 0; i < 128; i++) {
      if ((y[i >> 5] >>> (31 - (i & 31))) & 1) {
        z0 ^= v0;
        z1 ^= v1;
        z2 ^= v2;
        z3 ^= v3;
      }
      const carry = v3 & 1;
      v3 = (v3 >>> 1) | (v2 << 31);
      v2 = (v2 >>> 1) | (v1 << 31);
      v1 = (v1 >>> 1) | (v0 << 31);
      v0 = (v0 >>> 1) ^ (carry ? 0xe1000000 : 0);
    }
    y[0] = z0;
    y[1] = z1;
    y[2] = z2;
    y[3] = z3;
  };
  for (const part of [aad, text]) for (let o = 0; o < part.length; o += 16) block(word(part, o), word(part, o + 4), word(part, o + 8), word(part, o + 12));
  block(0, aad.length * 8, 0, text.length * 8);
  return y;
}

/** GCTR from counter block 2 on (counter 1 is for the tag); 96-bit IV. */
function gctr(aes: Aes, iv: Bytes, data: Bytes): number[] {
  const ctr = Uint8Array.from({ length: 16 }, (_, i) => iv[i] ?? 0);
  const out = new Array<number>(data.length);
  for (let o = 0, n = 2; o < data.length; o += 16, n++) {
    for (let i = 0; i < 4; i++) ctr[12 + i] = n >>> (24 - 8 * i);
    const ks = aes.encrypt(ctr);
    for (let i = 0; i < 16 && o + i < data.length; i++) out[o + i] = data[o + i] ^ ks[i];
  }
  return out;
}

function gcmTag(aes: Aes, iv: Bytes, aad: Bytes, cipher: Bytes): number[] {
  const s = ghash(aes.encrypt(new Uint8Array(16)), aad, cipher);
  const e = aes.encrypt([...Array.from({ length: 12 }, (_, i) => iv[i]), 0, 0, 0, 1]);
  return Array.from(e, (b, i) => b ^ ((s[i >> 2] >>> (24 - 8 * (i & 3))) & 0xff));
}

/** AES-GCM with a 96-bit IV and a 128-bit tag. */
export function gcmEncrypt(aes: Aes, iv: Bytes, aad: Bytes, plain: Bytes): { cipher: number[]; tag: number[] } {
  const cipher = gctr(aes, iv, plain);
  return { cipher, tag: gcmTag(aes, iv, aad, cipher) };
}

/** undefined = the tag does not match (the packet was changed, or the key is another one). */
export function gcmDecrypt(aes: Aes, iv: Bytes, aad: Bytes, cipher: Bytes, tag: Bytes): number[] | undefined {
  return gcmTag(aes, iv, aad, cipher).every((b, i) => b === tag[i]) ? gctr(aes, iv, cipher) : undefined;
}
