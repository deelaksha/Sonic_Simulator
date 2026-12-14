/**
 * Router forwarding path (spec §9, §10, §17). The key L3 learning moment:
 * the old Ethernet frame is discarded, the IP packet's TTL is decremented, and a
 * BRAND NEW Ethernet frame is built for the next hop. When TTL hits zero the
 * router returns ICMP Time Exceeded (this is what powers traceroute).
 */
import { Device, findInterface } from "../models/device";
import { NetInterface, ownsIp } from "../models/interface";
import { Frame } from "../models/packet";
import { isBroadcast, isMulticast, normalizeMac } from "../models/mac";
import { SimContext } from "../engine/context";
import { handleArpFrame } from "./arp";
import { emitReassembled, handleIcmpLocal, sendIcmpError } from "./icmp";
import { reassemble } from "./fragment";
import { routerReceiveV6 } from "./ipv6";
import { handleOspfFrame } from "./ospf";
import { dispatchL2, dispatchL3 } from "../control/daemon";
import { trapToCpu, runL3Ingress } from "../control/hooks";
import { vrfOf, ownsIpInVrf } from "../models/vrf";
import { isisPdu } from "./isis-wire";
import { receiveTrafficTcp } from "./traffic";
import { handleBgpFrame } from "./bgp";
import { handleDhcpRelay } from "./dhcp-relay";
import { acceptsVMac, ownsVipAsMaster } from "./vrrp";
import { ipOutput, IPV4_HEADER_BYTES } from "./ipv4";
import { ETH_HEADER_BYTES, ETH_FCS_BYTES, DOT1Q_BYTES } from "./ethernet";

/** Bytes above the IP header in a received frame (protocol-agnostic). */
function upperBytesOf(frame: Frame): number {
  const overhead = ETH_HEADER_BYTES + ETH_FCS_BYTES + (frame.vlan ? DOT1Q_BYTES : 0) + IPV4_HEADER_BYTES;
  return Math.max(0, frame.meta.sizeBytes - overhead);
}

export function routerReceive(
  ctx: SimContext,
  device: Device,
  ingress: NetInterface,
  inFrame: Frame,
): void {
  let frame = inFrame;
  // Host-interface traps: ARP, multicast/broadcast control, IP-to-me and TTL
  // expiry go from the ASIC to the CPU (where CoPP may police them); transit
  // traffic is forwarded in hardware and never reaches the CPU.
  // Multicast: only link-local groups (224.0.0.x: OSPF, VRRP, PIM hello…) and
  // IGMP/PIM are trapped; routed multicast data is replicated in hardware (l3Ingress).
  const mcastControl =
    frame.ipv4 !== undefined &&
    (frame.ipv4.dstIp.startsWith("224.0.0.") || frame.ipv4.protocolNumber === 2 || frame.ipv4.protocolNumber === 103);
  const toMe =
    !!frame.arp ||
    (frame.ipv4 !== undefined &&
      (isBroadcast(frame.ethernet.dstMac) ||
        (isMulticast(frame.ethernet.dstMac) && mcastControl) ||
        ownsIpInVrf(device, frame.ipv4.dstIp, vrfOf(device, ingress)) ||
        frame.ipv4.ttl <= 1));
  if (toMe && !trapToCpu(ctx, device, ingress, frame)) return;
  if (frame.arp) {
    handleArpFrame(ctx, device, ingress, frame);
    return;
  }

  if (frame.ipv6) {
    routerReceiveV6(ctx, device, ingress, frame);
    return;
  }

  // IS-IS is not IP: isisd reads the LLC frames from a packet socket (copp trap "isis").
  if (isisPdu(frame)) {
    if (trapToCpu(ctx, device, ingress, frame)) dispatchL2(ctx, device, ingress, frame);
    return;
  }

  // Control-plane daemons (OSPF, BGP, BFD, SNMP …) get packets for this router first.
  if (dispatchL3(ctx, device, ingress, frame)) return;

  if (frame.ospf) {
    handleOspfFrame(ctx, device, ingress, frame);
    return;
  }

  // BGP addressed to this router (TCP/179 unicast); otherwise fall through to forward.
  if (frame.bgp && frame.ipv4 && device.interfaces.some((i) => ownsIp(i, frame.ipv4!.dstIp))) {
    handleBgpFrame(ctx, device, ingress, frame);
    return;
  }

  // DHCP relay: intercept client broadcasts / server replies on relay-configured interfaces.
  if (frame.dhcp && handleDhcpRelay(ctx, device, ingress, frame)) return;

  if (!frame.ipv4) return;
  // NAT / PBR / multicast routing (lib/control/hooks.ts l3Ingress).
  const hooked = runL3Ingress(ctx, device, ingress, frame, vrfOf(device, ingress));
  if (!hooked) return;
  frame = hooked;
  const ip = frame.ipv4!;

  const dstMac = frame.ethernet.dstMac;
  // Accept frames to our own MAC, broadcast, or a VRRP virtual MAC we currently
  // master (Backups silently drop virtual-MAC frames — only the Master forwards).
  if (!isBroadcast(dstMac) && normalizeMac(dstMac) !== normalizeMac(ingress.mac) && !acceptsVMac(ctx.state, device, dstMac)) {
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${device.name}: frame not addressed to ${ingress.name} — dropped`,
      osiLayers: [2],
      frame,
    });
    return;
  }

  // Everything below happens in the ingress interface's VRF (separate routing table).
  const vrf = vrfOf(device, ingress);

  // Packet addressed to the router itself (in this VRF), or to a VRRP VIP we master.
  if (ownsIpInVrf(device, ip.dstIp, vrf) || ownsVipAsMaster(ctx.state, device, ip.dstIp)) {
    const whole = reassemble(device, frame);
    if (!whole) return; // wait for the other fragments
    if (whole !== frame) {
      emitReassembled(ctx, device, ingress, whole);
      frame = whole;
      if (dispatchL3(ctx, device, ingress, frame)) return;
    }
    if (frame.icmp) {
      handleIcmpLocal(ctx, device, ingress, frame);
      return;
    }
    // The answer to an NTP or DNS client on this switch.
    if (frame.ntp?.mode === "server" || frame.dns?.kind === "response") {
      ctx.recordUdp(device.id, frame);
      return;
    }
    // No daemon claimed it: a closed TCP port answers RST, as the Linux stack does.
    if (receiveTrafficTcp(ctx, device, ingress, frame)) return;
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${device.name}: no listener for ${ip.protocol} — dropped`,
      osiLayers: [4],
      frame,
    });
    if (frame.udp) sendIcmpError(ctx, device, ingress, frame, "dest-unreachable", 3);
    return;
  }

  // --- Forwarding ---
  // Link-layer broadcasts (e.g. a DHCP DISCOVER no relay claimed) are never routed
  // (Linux ip_forward drops pkt_type != PACKET_HOST; RFC 1812 5.3.5.1).
  if (isBroadcast(dstMac)) return;
  const newTtl = ip.ttl - 1;
  ctx.emit({
    type: "TTL_DECREMENT",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: ingress.id,
    interfaceName: ingress.name,
    message: `${device.name}: decrement TTL ${ip.ttl} → ${newTtl}`,
    osiLayers: [3],
  });

  if (newTtl <= 0) {
    ctx.emit({
      type: "ICMP_TIME_EXCEEDED",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${device.name}: TTL expired for ${ip.dstIp} → ICMP time exceeded to ${ip.srcIp}`,
      osiLayers: [3],
    });
    sendIcmpError(ctx, device, ingress, frame, "time-exceeded", 0);
    return;
  }

  const res = ipOutput(ctx, device, {
    srcIp: ip.srcIp,
    dstIp: ip.dstIp,
    ttl: newTtl,
    protocol: ip.protocol,
    identification: ip.identification,
    // Preserve the full upper-layer payload when forwarding (not just ICMP), so
    // routed UDP/TCP apps (NTP, DHCP, BGP, …) survive the hop.
    icmp: frame.icmp,
    udp: frame.udp,
    ntp: frame.ntp,
    dhcp: frame.dhcp,
    dns: frame.dns,
    tcp: frame.tcp,
    bgp: frame.bgp,
    sflow: frame.sflow,
    dscp: ip.dscp,
    upperBytes: upperBytesOf(frame),
    summary: frame.meta.summary,
    // Engine-built packets keep their bytes across the hop (TTL is re-applied on the wire).
    rawL3: frame.rawL3,
    vrf,
    forwarded: true,
    protocolNumber: ip.protocolNumber,
    packetId: frame.meta.packetId,
    dontFragment: ip.dontFragment ?? true,
    moreFragments: ip.moreFragments,
    fragmentOffset: ip.fragmentOffset,
  });

  if (!res.ok) {
    if (res.reason === "no-route") {
      ctx.emit({
        type: "ICMP_UNREACHABLE",
        deviceId: device.id,
        deviceName: device.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: `${device.name}: no route to ${ip.dstIp} → ICMP destination unreachable to ${ip.srcIp}`,
        osiLayers: [3],
      });
      sendIcmpError(ctx, device, ingress, frame, "dest-unreachable", 0);
    } else if (res.reason === "too-big") {
      const out = findInterface(device, res.egressInterfaceId!)!;
      ctx.emit({
        type: "FRAME_DROPPED",
        deviceId: device.id,
        deviceName: device.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: `${device.name}: packet to ${ip.dstIp} does not fit MTU ${res.mtu} of ${out.name} and may not be fragmented (DF) → ICMP fragmentation needed to ${ip.srcIp}`,
        osiLayers: [3],
        frame,
      });
      if (trapToCpu(ctx, device, ingress, frame, "l3_mtu_error")) sendIcmpError(ctx, device, ingress, frame, "dest-unreachable", 4, res.mtu);
    } else {
      ctx.emit({
        type: "FRAME_DROPPED",
        deviceId: device.id,
        deviceName: device.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: res.reason === "broadcast" ? `${device.name}: ${ip.dstIp} is a broadcast address of another network — not routed` : `${device.name}: could not forward to ${ip.dstIp} (${res.reason})`,
        osiLayers: [3],
        frame,
      });
      // The next hop did not answer ARP: host unreachable (RFC 1812 §5.2.7.1).
      if (res.reason === "arp-failed" && trapToCpu(ctx, device, ingress, frame, "neighbor_miss")) sendIcmpError(ctx, device, ingress, frame, "dest-unreachable", 1);
    }
  }
}
