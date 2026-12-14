/**
 * One packet followed through every device, built only from the events the simulation
 * recorded (the same ones the timeline, the animation and the terminal come from).
 */
import type { SimEvent } from "../engine/events";
import { describeFrame, Frame } from "../models/packet";
import { inetChecksum, frameToBytes } from "../sflow/wire";

/** A packet keeps this identity while routers rewrite its MACs, VLAN tag, TTL (and NAT its addresses). */
export function packetKey(f: Frame): string {
  if (f.meta.packetId) return f.meta.packetId;
  // Frames of events recorded before packets had an identity of their own.
  if (f.arp) return `arp|${f.arp.op}|${f.arp.senderIp}|${f.arp.targetIp}`;
  const icmp = f.icmp && `${f.icmp.type}|${f.icmp.identifier}|${f.icmp.sequence}`;
  if (f.ipv4) return `ip|${f.ipv4.protocol}|${f.ipv4.identification}|${icmp ?? ""}|${f.tcp ? `${f.tcp.flags}${f.tcp.seq}` : ""}`;
  if (f.ipv6) return `ip6|${f.ipv6.srcIp}|${f.ipv6.dstIp}|${f.ipv6.nextHeader}|${f.icmp6 ? `${f.icmp6.type}|${f.icmp6.sequence ?? f.icmp6.targetAddr}` : ""}|${f.udp?.srcPort ?? f.tcp?.seq ?? ""}`;
  return `frame|${f.id}`;
}

/** A packet and its answers: the same addresses, ports and numbers, whatever the direction. */
function conversation(f: Frame): string {
  const p = f.tcp ?? f.udp;
  const ends = (a: string, b: string) => [a, b].sort().join("|");
  if (f.arp) return `arp|${ends(f.arp.senderIp, f.arp.targetIp)}`;
  const ip = f.ipv4 ?? f.ipv6;
  if (!ip) return packetKey(f);
  if (p) return `${f.tcp ? "tcp" : "udp"}|${ends(`${ip.srcIp} ${p.srcPort}`, `${ip.dstIp} ${p.dstPort}`)}`;
  const echo = f.icmp ?? (f.icmp6?.type.startsWith("echo") ? f.icmp6 : undefined);
  return echo ? `icmp|${ends(ip.srcIp, ip.dstIp)}|${echo.identifier}|${echo.sequence}` : packetKey(f);
}

/** The trace a packet belongs to: named after its first packet, with all its packets in order. */
export function traceOf(events: readonly SimEvent[], key: string): { id: string; packets: string[] } {
  const sent = events.filter((e) => e.type === "FRAME_SENT" && e.frame);
  const one = sent.find((e) => packetKey(e.frame!) === key);
  const name = one && conversation((one.clear ?? one.frame)!);
  const packets = [...new Set(sent.filter((e) => conversation((e.clear ?? e.frame)!) === name).map((e) => packetKey(e.frame!)))];
  return { id: `T-${packets[0] ?? key}`, packets };
}

export interface HeaderChange {
  layer: string;
  field: string;
  before: string;
  after: string;
}

export interface Egress {
  event: SimEvent;
  port: string;
  to?: { deviceId: string; interfaceId: string };
  changes: HeaderChange[];
}

export interface Visit {
  deviceId: string;
  deviceName: string;
  ingress?: SimEvent;
  /** Decisions taken here, in order: learning, lookups, TTL, drops. */
  steps: SimEvent[];
  egress: Egress[];
  /** Why the packet went no further, when it did not leave. */
  end?: SimEvent;
}

export interface Journey {
  key: string;
  summary: string;
  visits: Visit[];
}

const ENDS = new Set(["FRAME_DROPPED", "ICMP_UNREACHABLE", "ICMP_TIME_EXCEEDED", "ICMP_ECHO_REPLY", "ICMP6_ECHO_REPLY"]);

/** The distinct packets of a command run, in the order they were first sent. */
export function packetsOf(events: readonly SimEvent[]): { key: string; summary: string; eventId: string; dropped: boolean }[] {
  const out = new Map<string, { key: string; summary: string; eventId: string; dropped: boolean }>();
  for (const e of events) {
    if (!e.frame) continue;
    const key = packetKey(e.frame);
    if (e.type === "FRAME_SENT" && !out.has(key)) out.set(key, { key, summary: (e.clear ?? e.frame).meta.summary, eventId: e.id, dropped: false });
    if (e.type === "FRAME_DROPPED" && out.has(key)) out.get(key)!.dropped = true;
  }
  return [...out.values()];
}

export function buildJourney(events: readonly SimEvent[], key: string): Journey | undefined {
  const mine = (e: SimEvent) => !!e.frame && packetKey(e.frame) === key;
  const firstSent = events.findIndex((e) => e.type === "FRAME_SENT" && mine(e));
  if (firstSent < 0) return undefined;
  const visits: Visit[] = [];
  const open = new Map<string, { visit: Visit; from: number }>(); // the visit a device is busy with

  const origin = events[firstSent];
  const visit = (e: SimEvent, i: number, ingress?: SimEvent): Visit => {
    const v: Visit = { deviceId: e.deviceId, deviceName: e.deviceName, ingress, steps: [], egress: [] };
    visits.push(v);
    open.set(e.deviceId, { visit: v, from: i });
    return v;
  };
  // What the sender did before the frame left: back to the previous frame it dealt with (an IP packet may have waited for ARP).
  let start = firstSent;
  const other = (e: SimEvent) => !!e.frame && (!e.frame.arp || !!origin.frame!.arp) && !mine(e);
  while (start > 0 && !other(events[start - 1])) start--;
  visit(origin, start - 1);

  events.forEach((e, i) => {
    if (i < start) return;
    if (e.type === "FRAME_RECEIVED" && mine(e)) {
      visit(e, i, e);
      return;
    }
    const o = open.get(e.deviceId);
    if (!o || i <= o.from) return;
    const v = o.visit;
    // An IP packet waits for ARP, so the ARP frames in between are part of its story; an ARP frame waits for nothing.
    if (e.type === "FRAME_RECEIVED" && (!e.frame?.arp || origin.frame!.arp)) {
      open.delete(e.deviceId); // busy with another packet now
      return;
    }
    if (e.type === "FRAME_SENT") {
      if (!mine(e)) return;
      const before = v.ingress?.frame;
      v.egress.push({
        event: e,
        port: e.interfaceName ?? "",
        to: e.link && { deviceId: e.link.toDeviceId, interfaceId: e.link.toInterfaceId },
        changes: before && e.frame ? headerChanges(before, e.frame) : [],
      });
      return;
    }
    if (e.frame && !mine(e)) return; // ARP and other packets handled in between
    v.steps.push(e);
    if (ENDS.has(e.type) && v.ingress) {
      v.end = e;
      open.delete(e.deviceId);
    }
  });
  return { key, summary: (origin.clear ?? origin.frame)!.meta.summary, visits };
}

export interface JourneySummary {
  /** IPv4 identification, as Wireshark shows it. Other packets carry no number of their own. */
  id?: string;
  protocol: string;
  source: string;
  destination: string;
  /** Devices where the packet arrived and went no further, without being dropped. */
  reached: string[];
  dropped: { device: string; reason: string }[];
}

export function journeySummary(j: Journey): JourneySummary {
  const sent = j.visits[0].egress[0].event;
  const f = (sent.clear ?? sent.frame)!;
  const ip = f.ipv4 ?? f.ipv6;
  const failed = (v: Visit) => !!v.end && /DROPPED|UNREACHABLE|EXCEEDED/.test(v.end.type);
  const port = f.tcp ?? f.udp;
  const at = (a: string, p?: number) => (p === undefined ? a : f.ipv6 ? `[${a}]:${p}` : `${a}:${p}`);
  const strip = (v: Visit) => v.end!.message.replace(`${v.deviceName}: `, "");
  return {
    id: f.ipv4 && `0x${f.ipv4.identification.toString(16).padStart(4, "0")}`,
    protocol: f.arp ? `ARP ${f.arp.op}` : f.tcp ? "TCP" : f.udp ? "UDP" : f.icmp ? "ICMP" : f.icmp6 ? "ICMPv6" : ip ? `IP protocol ${f.ipv4?.protocol ?? f.ipv6?.nextHeader}` : "Ethernet",
    source: f.arp?.senderIp ?? (ip ? at(ip.srcIp, port?.srcPort) : f.ethernet.srcMac),
    destination: f.arp?.targetIp ?? (ip ? at(ip.dstIp, port?.dstPort) : f.ethernet.dstMac),
    reached: j.visits.filter((v) => v.ingress && !v.egress.length && !failed(v)).map((v) => v.deviceName),
    dropped: j.visits.filter(failed).map((v) => ({ device: v.deviceName, reason: strip(v) })),
  };
}

/** Header fields by layer, with the checksums read from the bytes on the wire. */
export function headerFields(f: Frame): { layer: string; field: string; value: string }[] {
  const out = describeFrame(f).flatMap((l) => l.fields.map((x) => ({ layer: l.title, field: x.label, value: x.value })));
  const r = layerRanges(f);
  const bytes = frameToBytes(f);
  const hex = (at: number) => `0x${((bytes[at] << 8) | bytes[at + 1]).toString(16).padStart(4, "0")}`;
  for (const { layer, start, end } of r) {
    const at = layer === "Internet Protocol Version 4" ? start + 10 : layer === "Internet Control Message Protocol" ? start + 2 : layer === "User Datagram Protocol" ? start + 6 : layer === "Transmission Control Protocol" ? start + 16 : -1;
    if (at < 0 || at + 2 > bytes.length) continue;
    const ok = layer !== "Internet Protocol Version 4" || inetChecksum(Array.from(bytes.slice(start, end))) === 0;
    const last = out.map((x) => x.layer).lastIndexOf(layer);
    if (last >= 0) out.splice(last + 1, 0, { layer, field: "Checksum", value: `${hex(at)}${ok ? "" : " (wrong)"}` });
  }
  return out;
}

export function headerChanges(before: Frame, after: Frame): HeaderChange[] {
  const id = (x: { layer: string; field: string }) => `${x.layer}|${x.field}`;
  const b = new Map(headerFields(before).map((x) => [id(x), x]));
  const a = new Map(headerFields(after).map((x) => [id(x), x]));
  return [...new Set([...b.keys(), ...a.keys()])]
    .filter((k) => b.get(k)?.value !== a.get(k)?.value)
    .map((k) => ({ layer: (b.get(k) ?? a.get(k))!.layer, field: (b.get(k) ?? a.get(k))!.field, before: b.get(k)?.value ?? "—", after: a.get(k)?.value ?? "—" }));
}

/** Which bytes of frameToBytes() belong to which header; the rest is payload. */
export function layerRanges(f: Frame): { layer: string; start: number; end: number }[] {
  const out: { layer: string; start: number; end: number }[] = [];
  let at = 0;
  const add = (layer: string, n: number) => {
    out.push({ layer, start: at, end: at + n });
    at += n;
  };
  add("Ethernet II", f.vlan ? 12 : 14);
  if (f.vlan) add("802.1Q Virtual LAN", 6);
  const bytes = frameToBytes(f);
  if (f.arp) add("Address Resolution Protocol", 28);
  else if (f.ipv4) {
    add("Internet Protocol Version 4", f.rawL3 ? (bytes[at] & 0x0f) * 4 : 20);
    if (f.icmp) add("Internet Control Message Protocol", 8);
    else if (f.udp) add("User Datagram Protocol", 8);
    else if (f.tcp) add("Transmission Control Protocol", f.rawL3 ? (bytes[at + 12] >> 4) * 4 : 20);
  } else if (f.ipv6 && f.rawL3) add("Internet Protocol Version 6", 40);
  if (at < bytes.length) add("Payload", bytes.length - at);
  return out;
}

/** Some frames are kept as fields only, so there is no honest hex view of them. */
export const hasWireBytes = (f: Frame): boolean => !!f.rawL3 || !!f.arp || !!f.ipv4 || !!f.icmp6;

/** The VLAN a switch put the frame in, from its own lookup events. */
export function classifiedVlan(v: Visit): number | undefined {
  for (const e of v.steps) if (e.detail?.kind === "mac-learn" || e.detail?.kind === "mac-lookup") return e.detail.vlan;
  return v.ingress?.frame?.vlan?.vlanId;
}
