/**
 * SRv6 headend and packet format (RFC 8754 SRH, RFC 8986 H.Encaps): a static route out of
 * sr0 with `segments` puts the whole IPv4/IPv6 packet in a new IPv6 packet to the SIDs.
 *
 * Who sends decides the form, as on the switch:
 *  - Transit packets are encapsulated by the chip. fpmsyncd gives orchagent the first
 *    segment only (dplane_fpm_sonic.c: FPM_ROUTE_ENCAP_SRV6_VPN_SID = seg[0]) and the SID
 *    list is H.Encaps.Red, so one SID needs no routing header. SAI tunnel defaults:
 *    hop limit and DSCP are copied from the inner packet.
 *  - Packets of the CPU (ping on the switch) go through the kernel's seg6 encapsulation:
 *    H.Encaps with the routing header and every segment, hop limit 64 for IPv4.
 *
 * The receiving side (SIDs of this switch) is srv6-daemon.ts.
 */
import { SimContext } from "../engine/context";
import { Device, findInterface, isSwitch } from "../models/device";
import type { NetInterface } from "../models/interface";
import { isLinkLocal6 } from "../models/ipv6";
import { Frame, cloneFrame } from "../models/packet";
import { longestPrefixMatch6 } from "../models/route";
import { vrfOf } from "../models/vrf";
import { frameToBytes } from "../sflow/wire";
import { DOT1Q_BYTES, ETH_HEADER_BYTES } from "./ethernet";
import { Ip6OutputResult, ip6Output, ipv6Packet } from "./ipv6";
import { srv6State } from "./srv6-config";
import { NH, packetFrame, srhBytes } from "./srv6-wire";

/** The IP packet of a frame as bytes, without Ethernet header and padding. */
export function packetBytes(f: Frame): number[] {
  const b = Array.from(frameToBytes(f)).slice(ETH_HEADER_BYTES + (f.vlan ? DOT1Q_BYTES : 0));
  return b.slice(0, b[0] >> 4 === 6 ? 40 + ((b[4] << 8) | b[5]) : (b[2] << 8) | b[3]);
}

/**
 * The packet inside each outer packet, by its bytes array (as in vxlan-daemon.ts): the
 * bytes do not carry the model's own payload fields (DHCP, DNS, ICMP error quotes …).
 */
const tunnelled = new WeakMap<number[], Frame>();
/** A rewritten outer packet (shifted SID, removed SRH) still carries the same inner one. */
export function keepInner(from: number[] | undefined, to: number[]): void {
  const inner = from && tunnelled.get(from);
  if (inner) tunnelled.set(to, inner);
}

/** An IP packet as a frame; `outer`: the bytes it was carried in. */
export function frameOf(packet: number[], outer?: number[]): Frame {
  const frame = packetFrame(packet);
  const orig = outer && tunnelled.get(outer);
  const f = orig ? { ...cloneFrame(orig), id: frame.id, rawL3: orig.rawL3 ?? frame.rawL3 } : frame;
  const ip = f.ipv4 ?? f.ipv6;
  if (!orig) f.meta.summary = `${f.icmp ? `ICMP ${f.icmp.type}` : f.icmp6 ? `ICMPv6 ${f.icmp6.type}` : f.ipv6 ? "IPv6" : "IPv4"} ${ip?.srcIp} → ${ip?.dstIp}`;
  return f;
}

const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/**
 * Outer source of the chip's tunnel: dplane_fpm_sonic.c walks the default VRF's interfaces
 * by name and keeps the last one with a global IPv6 address. `encapsulation source-address`
 * is not sent to the chip.
 */
export function chipEncapSource(d: Device): string | undefined {
  return d.interfaces
    .filter((i) => vrfOf(d, i) === "default")
    .sort((a, b) => natural(a.name, b.name))
    .flatMap((i) => i.ipv6.find((a) => !isLinkLocal6(a.address))?.address ?? [])
    .pop();
}

function kernelEncapSource(d: Device, segment: string): string | undefined {
  const route = longestPrefixMatch6(d.routingTable6 ?? [], segment)?.route;
  const egress = route && findInterface(d, route.interfaceId);
  return srv6State(d).source ?? egress?.ipv6.find((a) => !isLinkLocal6(a.address))?.address ?? chipEncapSource(d);
}

/** sr0 has no address, so the kernel takes one from another interface of sr0's VRF, the default one. */
export const sr0SourceInterface = (d: Device, hasAddress: (i: NetInterface) => unknown): NetInterface | undefined =>
  d.interfaces.find((i) => i.adminState === "up" && vrfOf(d, i) === "default" && hasAddress(i));

/** Send `inner` (its Ethernet header is unused) over the segments of its route. */
export function srv6Output(ctx: SimContext, d: Device, segments: string[], inner: Frame, transit: boolean): Ip6OutputResult {
  const chip = transit && isSwitch(d.type);
  const packet = packetBytes(inner);
  const v6 = !!inner.ipv6;
  const nextHeader = v6 ? NH.IPV6 : NH.IPV4;
  const dst = segments[0];
  const src = chip ? chipEncapSource(d) : kernelEncapSource(d, dst);
  const where = { deviceId: d.id, deviceName: d.name, osiLayers: [3] };
  const ip = inner.ipv4 ?? inner.ipv6!;
  /** The chip drops silently: the sender gets no ICMP error. */
  const drop = (why: string, r: Ip6OutputResult): Ip6OutputResult => {
    ctx.emit({ type: "FRAME_DROPPED", ...where, message: `${d.name}: SRv6 encapsulation of ${ip.srcIp} → ${ip.dstIp} to ${dst}: ${why}`, frame: inner });
    return chip ? { ok: false, reason: "srv6" } : r;
  };
  if (!src) return drop("no global IPv6 address to use as source", { ok: false, reason: "no-egress" });

  const payload = chip ? packet : [...srhBytes(nextHeader, segments), ...packet];
  const hopLimit = chip || v6 ? (inner.ipv4?.ttl ?? inner.ipv6!.hopLimit) : 64;
  const trafficClass = !chip ? 0 : v6 ? ((packet[0] & 0x0f) << 4) | (packet[1] >> 4) : packet[1];
  const rawL3 = ipv6Packet({ src, dst, nextHeader: chip ? nextHeader : NH.ROUTING, hopLimit, trafficClass, payload });
  tunnelled.set(rawL3, inner);
  const overhead = rawL3.length - packet.length;
  const rest = chip && segments.length > 1 ? `; only the first of ${segments.length} segments reaches the chip` : "";
  ctx.emit({ type: "FRAME_FORWARDED", ...where, message: `${d.name}: SRv6 ${chip ? "H.Encaps.Red" : "H.Encaps"} ${ip.srcIp} → ${ip.dstIp} into ${src} → ${dst} (+${overhead} B${chip ? "" : ", SRH"})${rest}`, frame: inner });
  const r = ip6Output(ctx, d, {
    srcIp: src, dstIp: dst, hopLimit, nextHeader: "OTHER", rawL3, upperBytes: 0, underlay: true, forwarded: transit,
    packetId: inner.meta.packetId, summary: `SRv6 ${src} → ${dst} [${inner.meta.summary}]`,
  });
  if (r.reason === "too-big") return drop(`packet of ${packet.length} bytes + ${overhead} does not fit MTU ${r.mtu}`, { ...r, mtu: r.mtu! - overhead });
  if (!r.ok) return drop(r.reason === "no-route" ? `no route to the SID ${dst}` : `the next hop of the SID ${dst} does not answer (${r.reason})`, r);
  return r;
}
