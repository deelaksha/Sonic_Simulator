/** The segment routing header (RFC 8754) and what an IPv6 packet carries behind it, as bytes. */
import { ipv6Bytes, ipv6FromBytes } from "../models/ipv6";
import type { Frame } from "../models/packet";
import { bytesToFrame } from "../packetgen/frame";

/** Next Header values (IANA protocol numbers) that SRv6 uses. */
export const NH = { IPV4: 4, IPV6: 41, ROUTING: 43, ICMPV6: 58 } as const;

export interface Srh {
  nextHeader: number;
  segmentsLeft: number;
  /** In path order: the packet visits segments[0] first. On the wire the list is reversed. */
  segments: string[];
  /** Header length in bytes. */
  length: number;
}

/** Segment routing header (routing type 4, RFC 8754 §2) as H.Encaps builds it: Segments Left points at the first segment. */
export function srhBytes(nextHeader: number, segments: string[]): number[] {
  const last = segments.length - 1;
  return [nextHeader, segments.length * 2, 4, last, last, 0, 0, 0, ...[...segments].reverse().flatMap(ipv6Bytes)];
}

export function parseSrh(b: ArrayLike<number>, o: number): Srh | undefined {
  const length = (b[o + 1] + 1) * 8;
  if (b[o + 2] !== 4 || b.length < o + length) return undefined;
  const n = b[o + 4] + 1;
  if (8 + n * 16 > length) return undefined;
  const segments = Array.from({ length: n }, (_, i) => ipv6FromBytes(b, o + 8 + 16 * (n - 1 - i)));
  return { nextHeader: b[o], segmentsLeft: b[o + 3], segments, length };
}

/** An IPv4 or IPv6 packet as a frame with an empty Ethernet header. */
export const packetFrame = (packet: number[]): Frame =>
  bytesToFrame(Uint8Array.from([...new Array(12).fill(0), ...(packet[0] >> 4 === 6 ? [0x86, 0xdd] : [8, 0]), ...packet]), "");

/** Routing header and inner IP packet of an IPv6 packet; undefined when it has neither. */
export function tunnelParts(raw: number[] | undefined): { srh?: Srh; proto: number; body: number[]; inner?: Frame } | undefined {
  if (!raw || raw.length < 40 || raw[0] >> 4 !== 6) return undefined;
  const srh = raw[6] === NH.ROUTING ? parseSrh(raw, 40) : undefined;
  const proto = srh?.nextHeader ?? raw[6];
  const isIp = proto === NH.IPV4 || proto === NH.IPV6;
  if (!srh && !isIp) return undefined;
  const body = raw.slice(40 + (srh?.length ?? 0));
  return { srh, proto, body, ...(isIp ? { inner: packetFrame(body) } : {}) };
}
