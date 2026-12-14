/**
 * IPv4 output path (spec §9, §60): route lookup → next-hop ARP → new Ethernet
 * frame → transmit. Shared by hosts originating traffic and by ICMP replies.
 * Router forwarding lives in the router module and reuses resolveArp/buildFrame.
 */
import { Device, findInterface } from "../models/device";
import { Frame, IcmpPayload, IpProtocol, Ipv4Header, UdpHeader, NtpPayload, DhcpPayload, DnsPayload, TcpHeader, BgpPayload } from "../models/packet";
import { longestPrefixMatch, Route } from "../models/route";
import { ecmpFlowHash } from "./loadshare-hash";
import { cidrContains, isBroadcastIp } from "../models/ip";
import { mtuOf } from "../models/mtu";
import { isOwnAddress } from "../models/vrf";
import { BROADCAST_MAC, NULL_MAC } from "../models/mac";
import { peekFeatureState } from "../models/feature-state";
import { NetInterface } from "../models/interface";
import { SimContext } from "../engine/context";
import { RouteTableRow } from "../engine/events";
import { buildFrame } from "./ethernet";
import { resolveArp } from "./arp";
import { fragmentIpv4 } from "./fragment";
import { srv6Output } from "./srv6";

export const IPV4_HEADER_BYTES = 20;

/**
 * Snapshot the routing table for the inspector, flagging which routes CONTAIN the
 * destination IP and which one WON the longest-prefix match (spec §9 lesson).
 */
export function routeTableSnapshot(device: Device, dstIp: string, matched?: Route): RouteTableRow[] {
  return device.routingTable.map((r) => ({
    destination: r.destination,
    prefix: r.prefix,
    nextHop: r.nextHop,
    iface: findInterface(device, r.interfaceId)?.name ?? r.interfaceId,
    type: r.type,
    contains: cidrContains(r.destination, r.prefix, dstIp),
    matched: !!matched && r.destination === matched.destination && r.prefix === matched.prefix && r.type === matched.type,
  }));
}

export interface IpOutputOpts {
  srcIp: string;
  dstIp: string;
  ttl: number;
  protocol: IpProtocol;
  identification: number;
  icmp?: IcmpPayload;
  udp?: UdpHeader;
  ntp?: NtpPayload;
  dhcp?: DhcpPayload;
  dns?: DnsPayload;
  tcp?: TcpHeader;
  bgp?: BgpPayload;
  sflow?: Frame["sflow"];
  /** DiffServ code point of a transit packet, kept across the hop. */
  dscp?: number;
  /** Override the destination MAC (e.g. broadcast for DHCP); default resolves via ARP. */
  dstMacOverride?: string;
  /** Engine-built packet bytes (IP header onward) to carry verbatim (Frame.rawL3). */
  rawL3?: number[];
  /** IP protocol number when protocol is "OTHER". */
  protocolNumber?: number;
  /** VRF whose routing table is used (default "default"). */
  vrf?: string;
  /** Bound output interface (SO_BINDTODEVICE, `ping -I <iface>`): only routes out of it are used. */
  oif?: string;
  /** Set when a router/switch forwards a transit packet (not CPU-originated). */
  forwarded?: boolean;
  /** Identity of the transit packet (FrameMeta.packetId), kept across the hop. */
  packetId?: string;
  /** DF bit: true = never fragment; false = may be fragmented on the way; unset = as Linux (path MTU discovery). */
  dontFragment?: boolean;
  /** Set when the transit packet is itself a fragment. */
  moreFragments?: boolean;
  fragmentOffset?: number;
  upperBytes: number; // bytes above the IP header (L4 + data)
  summary: string;
}

export interface IpOutputResult {
  ok: boolean;
  reason?: "no-route" | "no-egress" | "arp-failed" | "too-big" | "broadcast" | "srv6";
  egressInterfaceId?: string;
  /** "too-big": the MTU the packet does not fit. */
  mtu?: number;
}

/** Path MTUs a device has learned from "fragmentation needed" messages (RFC 1191), by destination. */
export const PMTU_STATE = "pmtu";
export function pathMtu(device: Device, dstIp: string, egress: NetInterface): number {
  return Math.min(mtuOf(device, egress), peekFeatureState<Record<string, number>>(device, PMTU_STATE)?.[dstIp] ?? Infinity);
}

export function ipOutput(ctx: SimContext, device: Device, opts: IpOutputOpts): IpOutputResult {
  if (!opts.forwarded && !opts.dstMacOverride && isOwnAddress(device, opts.dstIp, opts.vrf)) return localOutput(ctx, device, opts);
  const l4 = opts.udp ? [opts.udp.srcPort, opts.udp.dstPort] : opts.tcp ? [opts.tcp.srcPort, opts.tcp.dstPort] : [0, 0];
  const flow = ecmpFlowHash(device, opts.srcIp, opts.dstIp, opts.protocolNumber ?? opts.protocol, l4[0], l4[1]);
  const table = opts.oif ? device.routingTable.filter((r) => r.interfaceId === opts.oif) : device.routingTable;
  const match = longestPrefixMatch(table, opts.dstIp, opts.vrf, flow);
  const egress = match ? findInterface(device, match.route.interfaceId) : undefined;

  ctx.emit({
    type: "ROUTE_LOOKUP",
    deviceId: device.id,
    deviceName: device.name,
    message: `${device.name}: routing lookup for ${opts.dstIp}`,
    osiLayers: [3],
    detail: {
      kind: "route-lookup",
      destinationIp: opts.dstIp,
      result: match ? "matched" : "no-route",
      outputInterface: egress?.name,
      nextHop: match ? match.route.nextHop : undefined,
      routingTable: routeTableSnapshot(device, opts.dstIp, match?.route),
    },
  });

  if (!match) return { ok: false, reason: "no-route" };
  if (match.route.srv6) {
    const r = srv6Output(ctx, device, match.route.srv6.segments, ipFrame(opts, NULL_MAC, NULL_MAC, opts.dontFragment), !!opts.forwarded);
    return { ...r, reason: r.reason === "ndp-failed" ? "arp-failed" : r.reason };
  }
  if (!egress) return { ok: false, reason: "no-egress" };

  const via = match.route.nextHop ? `via ${match.route.nextHop}` : "connected";
  ctx.emit({
    type: "ROUTE_MATCH",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: egress.id,
    interfaceName: egress.name,
    message: `${device.name}: match ${match.route.destination}/${match.route.prefix} (${match.route.type}) ${via} dev ${egress.name}`,
    osiLayers: [3],
  });

  const broadcast = isBroadcastIp(opts.dstIp, egress.ipv4);
  // A router does not turn a packet into a broadcast on another network (bc_forwarding=0, RFC 2644).
  if (broadcast && opts.forwarded) return { ok: false, reason: "broadcast", egressInterfaceId: egress.id };

  const size = opts.rawL3?.length ?? IPV4_HEADER_BYTES + opts.upperBytes;
  const mtu = opts.forwarded ? mtuOf(device, egress) : pathMtu(device, opts.dstIp, egress);
  const df = opts.dontFragment ?? (opts.forwarded ? true : opts.rawL3 ? undefined : size <= mtu);
  if (size > mtu && df) return { ok: false, reason: "too-big", egressInterfaceId: egress.id, mtu };

  // DHCP and other broadcast traffic supply the L2 destination directly; unicast resolves via ARP.
  const mac = opts.dstMacOverride ?? (broadcast ? BROADCAST_MAC : undefined) ?? resolveArp(ctx, device, egress, match.nextHopIp);
  if (!mac) return { ok: false, reason: "arp-failed", egressInterfaceId: egress.id };

  const frame = ipFrame(opts, egress.mac, mac, df);

  ctx.emit({
    type: "IP_PACKET_CREATED",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: egress.id,
    interfaceName: egress.name,
    message: `${device.name}: created IP packet ${opts.srcIp} → ${opts.dstIp} (${opts.protocol}, ttl ${opts.ttl})`,
    osiLayers: [3],
    frame,
  });

  if (size > mtu) {
    const pieces = fragmentIpv4(frame, mtu);
    ctx.emit({
      type: "IP_FRAGMENTED",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: egress.id,
      interfaceName: egress.name,
      message: `${device.name}: ${size}-byte packet to ${opts.dstIp} does not fit MTU ${mtu} of ${egress.name} → ${pieces.length} fragments`,
      osiLayers: [3],
      frame,
    });
    for (const p of pieces) ctx.transmit(device.id, egress.id, p);
  } else ctx.transmit(device.id, egress.id, frame);
  return { ok: true, egressInterfaceId: egress.id };
}

function ipFrame(opts: IpOutputOpts, srcMac: string, dstMac: string, df?: boolean): Frame {
  const ipv4: Ipv4Header = {
    srcIp: opts.srcIp,
    dstIp: opts.dstIp,
    ttl: opts.ttl,
    protocol: opts.protocol,
    identification: opts.identification,
    ...(opts.protocolNumber !== undefined ? { protocolNumber: opts.protocolNumber } : {}),
    ...(opts.dscp !== undefined ? { dscp: opts.dscp } : {}),
    ...(df === false ? { dontFragment: false } : {}),
    ...(opts.moreFragments ? { moreFragments: true } : {}),
    ...(opts.fragmentOffset ? { fragmentOffset: opts.fragmentOffset } : {}),
  };
  const frame = buildFrame(
    {
      srcMac,
      dstMac,
      etherType: "IPv4",
      payloadBytes: opts.rawL3 ? opts.rawL3.length : IPV4_HEADER_BYTES + opts.upperBytes,
      summary: opts.summary,
    },
    { ipv4, icmp: opts.icmp, udp: opts.udp, ntp: opts.ntp, dhcp: opts.dhcp, dns: opts.dns, tcp: opts.tcp, bgp: opts.bgp },
  );
  if (opts.sflow) frame.sflow = opts.sflow;
  if (opts.rawL3) frame.rawL3 = opts.rawL3;
  if (opts.forwarded) frame.meta.forwarded = true;
  if (opts.packetId) frame.meta.packetId = opts.packetId;
  return frame;
}

/** A packet to one of the device's own addresses goes over the loopback interface: no ARP, no cable. */
function localOutput(ctx: SimContext, device: Device, opts: IpOutputOpts): IpOutputResult {
  const at = device.interfaces.find((i) => i.ipv4.some((a) => a.address === opts.dstIp)) ?? device.interfaces[0];
  if (!at) return { ok: false, reason: "no-egress" };
  const frame = ipFrame(opts, at.mac, at.mac, opts.dontFragment);
  ctx.emit({
    type: "IP_PACKET_CREATED",
    deviceId: device.id,
    deviceName: device.name,
    message: `${device.name}: ${opts.dstIp} is an address of this device → delivered over loopback, nothing is sent`,
    osiLayers: [3],
    frame,
  });
  ctx.loopback(device.id, at.id, frame);
  return { ok: true, egressInterfaceId: at.id };
}
