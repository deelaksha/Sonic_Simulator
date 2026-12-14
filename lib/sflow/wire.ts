/**
 * Frame → on-the-wire bytes (no FCS). The simulator's Frame is a typed object;
 * sFlow's sampled-header record (and `tcpdump -X`) need the real octets, so this
 * serializes Ethernet / 802.1Q / ARP / IPv4 (with header checksum) / ICMP / UDP /
 * TCP headers and zero-fills the rest of the frame up to its recorded size.
 */
import { Frame, Icmp6Payload } from "../models/packet";
import { ipv6Bytes } from "../models/ipv6";
import { dhcpBytes, dnsBytes, ntpBytes } from "./app-bytes";
import { ETH_FCS_BYTES } from "../protocols/ethernet";

export const ETHERTYPE: Record<string, number> = { IPv4: 0x0800, ARP: 0x0806, IPv6: 0x86dd };
const IPPROTO: Record<string, number> = { ICMP: 1, TCP: 6, UDP: 17, OSPF: 89 };
const ICMP_TYPE: Record<string, number> = {
  "echo-reply": 0,
  "dest-unreachable": 3,
  "echo-request": 8,
  "time-exceeded": 11,
};
const TCP_FLAG_BITS: Record<string, number> = { FIN: 0x01, SYN: 0x02, RST: 0x04, PSH: 0x08, ACK: 0x10, URG: 0x20 };

function macBytes(mac: string): number[] {
  return mac.split(":").map((h) => parseInt(h, 16) & 0xff);
}

function ipBytes(ip: string): number[] {
  return ip.split(".").map((o) => parseInt(o, 10) & 0xff);
}

function u16(n: number): number[] {
  return [(n >> 8) & 0xff, n & 0xff];
}

function u32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

/** RFC 1071 internet checksum. */
export function inetChecksum(bytes: number[]): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 2) sum += (bytes[i] << 8) + (bytes[i + 1] ?? 0);
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return ~sum & 0xffff;
}

/** Captured length of the frame on the wire (what tcpdump calls "length"). */
export function wireLength(frame: Frame): number {
  return frame.meta.sizeBytes - ETH_FCS_BYTES;
}

export function frameToBytes(frame: Frame): Uint8Array {
  const total = wireLength(frame);
  const out: number[] = [...macBytes(frame.ethernet.dstMac), ...macBytes(frame.ethernet.srcMac)];
  if (frame.vlan) out.push(0x81, 0x00, ...u16(((frame.vlan.priority & 7) << 13) | (frame.vlan.vlanId & 0xfff)));
  out.push(...u16(frame.ethernet.typeCode ?? ETHERTYPE[frame.ethernet.etherType] ?? 0));
  const l2 = out.length;

  if (frame.rawL3) {
    // Engine-built packet: the L2 header is rebuilt (it changes per hop: MACs,
    // 802.1Q tag), the rest is carried as built with TTL/hop-limit re-applied.
    const l3 = [...frame.rawL3];
    if (frame.ipv4 && l3.length >= 20) {
      const ihl = (l3[0] & 0x0f) * 4;
      l3[8] = frame.ipv4.ttl & 0xff;
      if (frame.ipv4.dontFragment === false) l3[6] &= ~0x40;
      l3[10] = l3[11] = 0;
      const ck = inetChecksum(l3.slice(0, ihl));
      l3[10] = ck >> 8;
      l3[11] = ck & 0xff;
    } else if (frame.ipv6 && l3.length >= 40) {
      l3[7] = frame.ipv6.hopLimit & 0xff;
    }
    out.push(...l3);
    while (out.length < total) out.push(0);
    return Uint8Array.from(out);
  }

  if (frame.arp) {
    const a = frame.arp;
    out.push(0, 1, 0x08, 0x00, 6, 4, ...u16(a.op === "request" ? 1 : 2));
    out.push(...macBytes(a.senderMac), ...ipBytes(a.senderIp), ...macBytes(a.targetMac), ...ipBytes(a.targetIp));
  } else if (frame.ipv4) {
    const ip = frame.ipv4;
    const ipTotal = frame.udp ? 20 + frame.udp.length : total - l2;
    const hdr = [
      0x45, ((ip.dscp ?? 0) << 2) & 0xfc, ...u16(ipTotal), ...u16(ip.identification & 0xffff), ip.dontFragment === false ? 0 : 0x40, 0x00,
      ip.ttl & 0xff, IPPROTO[ip.protocol] ?? 0, 0, 0, ...ipBytes(ip.srcIp), ...ipBytes(ip.dstIp),
    ];
    const ck = inetChecksum(hdr);
    hdr[10] = ck >> 8;
    hdr[11] = ck & 0xff;
    out.push(...hdr);
    if (frame.icmp) {
      const ic = frame.icmp;
      out.push(ICMP_TYPE[ic.type] ?? 0, ic.code & 0xff, 0, 0);
      // An error carries no identifier: unused (or the next-hop MTU), then the start of the packet it is about.
      if (ic.originalBytes) out.push(0, 0, ...u16(ic.mtu ?? 0), ...ic.originalBytes);
      else out.push(...u16(ic.identifier & 0xffff), ...u16(ic.sequence & 0xffff));
    } else if (frame.udp) {
      out.push(...u16(frame.udp.srcPort), ...u16(frame.udp.dstPort), ...u16(frame.udp.length), 0, 0);
      if (frame.sflow) out.push(...frame.sflow.datagram);
      else if (frame.dns) out.push(...dnsBytes(frame.dns));
      else if (frame.dhcp) out.push(...dhcpBytes(frame.dhcp));
      else if (frame.ntp) out.push(...ntpBytes(frame.ntp));
    } else if (frame.tcp) {
      const t = frame.tcp;
      const flags = t.flags.reduce((f, name) => f | (TCP_FLAG_BITS[name] ?? 0), 0);
      out.push(...u16(t.srcPort), ...u16(t.dstPort), ...u32(t.seq), ...u32(t.ack), 0x50, flags, ...u16(t.window), 0, 0, 0, 0);
    }
  } else if (frame.ipv6 && frame.icmp6) {
    const ip = frame.ipv6;
    const len = total - l2 - 40;
    const body = [...icmp6Bytes(frame.icmp6), ...new Array(len).fill(0)].slice(0, len);
    const ends = [...ipv6Bytes(ip.srcIp), ...ipv6Bytes(ip.dstIp)];
    const ck = inetChecksum([...ends, ...u32(len), 0, 0, 0, 58, ...body]);
    [body[2], body[3]] = u16(ck);
    out.push(0x60, 0, 0, 0, ...u16(len), 58, ip.hopLimit & 0xff, ...ends, ...body);
  }
  while (out.length < total) out.push(0);
  if (frame.ipv4 && (frame.icmp || frame.udp || frame.tcp)) l4Checksum(out, l2);
  return Uint8Array.from(out);
}

const ICMP6_TYPE: Record<string, number> = {
  "dest-unreachable": 1, "packet-too-big": 2, "time-exceeded": 3, "echo-request": 128, "echo-reply": 129, "neighbor-solicitation": 135, "neighbor-advertisement": 136,
};

/** ICMPv6 message (RFC 4443, RFC 4861 §4.3-4.4), checksum left zero. */
function icmp6Bytes(i: Icmp6Payload): number[] {
  const head = [ICMP6_TYPE[i.type] ?? 0, i.code & 0xff, 0, 0];
  if (i.targetAddr) {
    const na = i.type === "neighbor-advertisement";
    const lla = i.linkLayerAddr ? [na ? 2 : 1, 1, ...macBytes(i.linkLayerAddr)] : [];
    return [...head, na ? i.naFlags ?? 0x60 : 0, 0, 0, 0, ...ipv6Bytes(i.targetAddr), ...lla];
  }
  if (i.originalBytes) return [...head, ...u32(i.mtu ?? 0), ...i.originalBytes];
  return [...head, ...u16(i.identifier ?? 0), ...u16(i.sequence ?? 0)];
}

/** Fill in the ICMP / UDP / TCP checksum of the IPv4 packet starting at `l3` (RFC 792, 768, 9293). */
function l4Checksum(out: number[], l3: number): void {
  const l4 = l3 + 20;
  const end = Math.min(out.length, l3 + ((out[l3 + 2] << 8) | out[l3 + 3]));
  const proto = out[l3 + 9];
  const at = l4 + (proto === 1 ? 2 : proto === 17 ? 6 : 16);
  const body = out.slice(l4, end);
  const pseudo = proto === 1 ? [] : [...out.slice(l3 + 12, l3 + 20), 0, proto, ...u16(body.length)];
  const ck = inetChecksum([...pseudo, ...body]);
  const value = proto === 17 && ck === 0 ? 0xffff : ck; // 0 means "no checksum" in UDP
  out[at] = value >> 8;
  out[at + 1] = value & 0xff;
}
