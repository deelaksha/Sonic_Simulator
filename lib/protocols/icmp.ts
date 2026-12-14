/**
 * ICMP engine (spec §16, §17). Echo request/reply + error messages. Replies are
 * routed back through the real IP output path, so ping timing/output is derived
 * from the actual packet journey — never hardcoded.
 */
import { Device } from "../models/device";
import { NetInterface, primaryIpv4 } from "../models/interface";
import { isBroadcast, isMulticast } from "../models/mac";
import { featureState } from "../models/feature-state";
import { Frame, IcmpPayload, IcmpType } from "../models/packet";
import { SimContext } from "../engine/context";
import { DOT1Q_BYTES, ETH_FCS_BYTES, ETH_HEADER_BYTES } from "./ethernet";
import { IPV4_HEADER_BYTES, ipOutput, PMTU_STATE } from "./ipv4";
import { ipv4Packet, IPPROTO } from "../control/packet";
import { frameToBytes, inetChecksum } from "../sflow/wire";
import { vrfOf } from "../models/vrf";

export const ICMP_HEADER_BYTES = 8;
export const ICMP_ECHO_DATA_BYTES = 56; // → 64-byte ICMP message, matching `ping`
export const ICMP_ECHO_TOTAL = ICMP_HEADER_BYTES + ICMP_ECHO_DATA_BYTES;

export function echoPayload(type: IcmpType, identifier: number, sequence: number): IcmpPayload {
  return { type, code: 0, identifier, sequence };
}

/** An ICMP error carries the IP header and 8 bytes of the packet it is about (RFC 792). */
const ICMP_ERROR_ORIGINAL_BYTES = IPV4_HEADER_BYTES + 8;

/**
 * Report a packet that went wrong here to its sender. Not about an ICMP error, a
 * broadcast or multicast, a later fragment, or a packet without a real sender
 * (RFC 1122 §3.2.2, RFC 1812 §4.3.2.7).
 */
export function sendIcmpError(ctx: SimContext, device: Device, ingress: NetInterface, frame: Frame, type: "time-exceeded" | "dest-unreachable", code: number, mtu?: number): void {
  const ip = frame.ipv4!;
  if (frame.icmp && frame.icmp.type !== "echo-request" && frame.icmp.type !== "echo-reply") return;
  if (ip.fragmentOffset || isBroadcast(frame.ethernet.dstMac) || isMulticast(frame.ethernet.dstMac)) return;
  const first = Number(ip.srcIp.split(".")[0]);
  if (first === 0 || first === 127 || first >= 224) return;
  const from = primaryIpv4(ingress);
  if (!from) return; // no address to send the error from
  const l4 = frame.tcp ?? frame.udp;
  const id = frame.icmp?.identifier ?? 0;
  const l3 = ETH_HEADER_BYTES + (frame.vlan ? DOT1Q_BYTES : 0);
  ipOutput(ctx, device, {
    vrf: vrfOf(device, ingress), // icmp_send routes the error in the ingress interface's VRF (l3mdev)
    srcIp: from.address,
    dstIp: ip.srcIp,
    ttl: 64,
    protocol: "ICMP",
    identification: id,
    dontFragment: false,
    icmp: {
      type,
      code,
      identifier: id,
      sequence: frame.icmp?.sequence ?? 0,
      mtu,
      errorInfo: `IP ${ip.srcIp} → ${ip.dstIp}`,
      original: { srcIp: ip.srcIp, dstIp: ip.dstIp, protocol: ip.protocol, srcPort: l4?.srcPort ?? id, dstPort: l4?.dstPort ?? id },
      originalBytes: Array.from(frameToBytes(frame)).slice(l3, l3 + ICMP_ERROR_ORIGINAL_BYTES),
    },
    upperBytes: ICMP_HEADER_BYTES + ICMP_ERROR_ORIGINAL_BYTES,
    summary: `ICMP ${type} → ${ip.srcIp}`,
  });
}

export function emitReassembled(ctx: SimContext, device: Device, ingress: NetInterface, frame: Frame): void {
  ctx.emit({
    type: "IP_REASSEMBLED",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: ingress.id,
    interfaceName: ingress.name,
    message: `${device.name}: all fragments of the packet from ${frame.ipv4!.srcIp} arrived → ${frame.rawL3!.length} bytes`,
    osiLayers: [3],
    frame,
  });
}

/** The echo reply to a packet kept as bytes: the same data back, as type 0 (RFC 792). */
function echoReplyBytes(frame: Frame): number[] {
  const ip = frame.ipv4!;
  const raw = frame.rawL3!;
  const msg = raw.slice((raw[0] & 0x0f) * 4, (raw[2] << 8) | raw[3]);
  msg[0] = msg[2] = msg[3] = 0;
  const ck = inetChecksum(msg);
  [msg[2], msg[3]] = [ck >> 8, ck & 0xff];
  return ipv4Packet({ src: ip.dstIp, dst: ip.srcIp, proto: IPPROTO.ICMP, ttl: 64, id: frame.icmp!.identifier, payload: msg });
}

/**
 * Local delivery of an ICMP packet addressed to this device.
 * Echo request → generate and route an echo reply.
 * Echo reply → signal the origin that its ping succeeded.
 */
export function handleIcmpLocal(
  ctx: SimContext,
  device: Device,
  ingress: NetInterface,
  frame: Frame,
): void {
  const icmp = frame.icmp;
  const ip = frame.ipv4;
  if (!icmp || !ip) return;

  if (icmp.type === "echo-request") {
    const reply = echoPayload("echo-reply", icmp.identifier, icmp.sequence);
    ctx.emit({
      type: "ICMP_ECHO_REPLY",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${device.name}: echo request from ${ip.srcIp} → sending echo reply`,
      osiLayers: [3],
    });
    // The request's ICMP message: without Ethernet header, 802.1Q tag, IP header and frame check.
    const overhead = ETH_HEADER_BYTES + (frame.vlan ? DOT1Q_BYTES : 0) + IPV4_HEADER_BYTES + ETH_FCS_BYTES;
    const reqUpper = Math.max(ICMP_HEADER_BYTES, frame.meta.sizeBytes - overhead);
    ipOutput(ctx, device, {
      vrf: vrfOf(device, ingress), // reply leaves through the VRF the request came in on
      srcIp: ip.dstIp, // reply comes from the address that was pinged
      dstIp: ip.srcIp,
      ttl: 64,
      protocol: "ICMP",
      identification: icmp.identifier,
      icmp: reply,
      dontFragment: false, // the kernel's ICMP socket does not do path MTU discovery
      rawL3: frame.rawL3 && echoReplyBytes(frame),
      upperBytes: reqUpper,
      summary: `ICMP echo reply id ${icmp.identifier} seq ${icmp.sequence}`,
    });
    return;
  }

  // Fragmentation needed: remember the MTU of the path (RFC 1191).
  if (icmp.type === "dest-unreachable" && icmp.code === 4 && icmp.mtu && icmp.original) {
    featureState<Record<string, number>>(device, PMTU_STATE, () => ({}))[icmp.original.dstIp] = icmp.mtu;
  }

  // Echo replies — and ICMP errors about our probes (ping reports "Time to live exceeded").
  if (icmp.type === "echo-reply" || icmp.type === "time-exceeded" || icmp.type === "dest-unreachable") {
    ctx.recordEchoReply(device.id, frame);
  }
}
