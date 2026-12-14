/**
 * DNS, DHCP and NTP messages as the octets their RFCs define (1035, 2131/2132,
 * 5905), built from the typed payloads. Transaction ids are derived from the
 * name or client, so a question and its answer carry the same one.
 */
import { DhcpPayload, DnsPayload, NtpPayload } from "../models/packet";

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const ip4 = (ip?: string) => (ip ? ip.split(".").map(Number) : [0, 0, 0, 0]);
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const hash = (s: string) => Array.from(s).reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

/** TTL of the A records the simulated servers hand out. */
const DNS_TTL = 300;

export function dnsBytes(d: DnsPayload): number[] {
  const response = d.kind === "response";
  const name = d.name.toLowerCase().replace(/\.$/, "");
  const flags = 0x0100 | (response ? 0x8080 : 0) | (d.rcode === "nxdomain" ? 3 : 0); // RD; QR + RA; RCODE
  const qname = [...name.split(".").flatMap((l) => [l.length, ...ascii(l)]), 0];
  return [
    ...u16(hash(name)), ...u16(flags), ...u16(1), ...u16(d.address ? 1 : 0), 0, 0, 0, 0,
    ...qname, ...u16(1), ...u16(1), // type A, class IN
    ...(d.address ? [0xc0, 12, ...u16(1), ...u16(1), ...u32(DNS_TTL), ...u16(4), ...ip4(d.address)] : []), // name: pointer to the question
  ];
}

const DHCP_TYPE: Record<DhcpPayload["messageType"], number> = { discover: 1, offer: 2, request: 3, ack: 5, nak: 6, release: 7 };

export function dhcpBytes(d: DhcpPayload): number[] {
  const type = DHCP_TYPE[d.messageType];
  const reply = type === 2 || type === 5 || type === 6;
  const mac = d.clientMac.split(":").map((h) => parseInt(h, 16));
  const opt = (code: number, data: number[]) => [code, data.length, ...data];
  return [
    reply ? 2 : 1, 1, 6, d.giaddr && !reply ? 1 : 0, ...u32(hash(d.clientMac)), 0, 0, 0x80, 0, // broadcast flag: the client has no address yet
    ...ip4(d.ciaddr), ...ip4(reply ? d.yourIp : undefined), 0, 0, 0, 0, ...ip4(d.giaddr),
    ...mac, ...new Array(10 + 64 + 128).fill(0), 0x63, 0x82, 0x53, 0x63,
    ...opt(53, [type]),
    ...(d.serverIp ? opt(54, ip4(d.serverIp)) : []),
    ...(d.requestedIp ? opt(50, ip4(d.requestedIp)) : []),
    ...(d.leaseSeconds !== undefined ? opt(51, u32(d.leaseSeconds)) : []),
    ...(d.prefix !== undefined ? opt(1, u32(d.prefix ? (0xffffffff << (32 - d.prefix)) >>> 0 : 0)) : []),
    ...(d.gateway ? opt(3, ip4(d.gateway)) : []),
    ...(d.dns ? opt(6, ip4(d.dns)) : []),
    255,
  ];
}

/** Seconds from 1900 (NTP era 0) to 1970. */
const NTP_UNIX = 2208988800;
const ntpTime = (ms?: number) => (ms === undefined ? u32(0).concat(u32(0)) : [...u32(Math.floor(ms / 1000) + NTP_UNIX), ...u32(Math.floor(((ms % 1000) / 1000) * 2 ** 32))]);

export function ntpBytes(n: NtpPayload): number[] {
  return [
    ((n.version & 7) << 3) | (n.mode === "client" ? 3 : 4), n.stratum, 6, 0xec, // poll 64 s, precision 2^-20
    ...new Array(12).fill(0), // root delay, root dispersion, reference id: not modelled
    ...new Array(8).fill(0), ...ntpTime(n.originateTs), ...ntpTime(n.receiveTs), ...ntpTime(n.transmitTs),
  ];
}
