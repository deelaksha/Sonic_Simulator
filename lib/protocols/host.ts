/**
 * Host receive path (spec §16). A host consumes traffic addressed to it and
 * does NOT forward IP for other destinations (that is the router's job).
 */
import { Device } from "../models/device";
import { NetInterface } from "../models/interface";
import { Frame } from "../models/packet";
import { isBroadcast, isMulticast, normalizeMac } from "../models/mac";
import { SimContext } from "../engine/context";
import { handleArpFrame } from "./arp";
import { isBroadcastIp } from "../models/ip";
import { isOwnAddress, vrfOf } from "../models/vrf";
import { emitReassembled, handleIcmpLocal } from "./icmp";
import { reassemble } from "./fragment";
import { handleUdp } from "./udpapp";
import { hostReceiveV6 } from "./ipv6";
import { countIcmpDelivery, receiveTrafficTcp } from "./traffic";
import { dispatchL3 } from "../control/daemon";
import { hostIngressConsumed } from "../control/hooks";

export function hostReceive(
  ctx: SimContext,
  device: Device,
  ingress: NetInterface,
  inFrame: Frame,
): void {
  let frame = inFrame;
  if (frame.arp) {
    handleArpFrame(ctx, device, ingress, frame);
    return;
  }

  if (frame.ipv6) {
    hostReceiveV6(ctx, device, ingress, frame);
    return;
  }

  // OSPF multicast Hellos reach hosts on the segment; hosts don't run OSPF.
  if (frame.ospf) return;

  if (!frame.ipv4) return;

  // Multicast receivers etc. (lib/control/hooks.ts hostIngress).
  if (hostIngressConsumed(ctx, device, ingress, frame)) return;

  // NIC address filter: accept our unicast or broadcast only.
  const dstMac = frame.ethernet.dstMac;
  if (!isBroadcast(dstMac) && normalizeMac(dstMac) !== normalizeMac(ingress.mac)) {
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

  // The "internet" upstream answers for any address routed to it (models public
  // reachability — ping/NTP to a public IP is served from that IP).
  const dstIp = frame.ipv4.dstIp;
  const local = device.type === "internet" || isOwnAddress(device, dstIp, vrfOf(device, ingress));
  const broadcast = isBroadcastIp(dstIp, ingress.ipv4);
  if (local || broadcast) {
    const whole = reassemble(device, frame);
    if (!whole) return; // wait for the other fragments
    if (whole !== frame) emitReassembled(ctx, device, ingress, whole);
    frame = whole;
  }

  // Control-plane daemons (SNMP agent, BFD, BGP on a management port, …).
  if (dispatchL3(ctx, device, ingress, frame)) return;

  // A DHCP answer may be sent to the address the client does not have yet.
  if (frame.udp && (local || broadcast || isMulticast(dstMac) || frame.dhcp)) {
    handleUdp(ctx, device, ingress, frame);
    return;
  }

  if (!local) {
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: device.id,
      deviceName: device.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: broadcast
        ? `${device.name}: does not answer a ping to a broadcast address (icmp_echo_ignore_broadcasts)`
        : `${device.name}: ${dstIp} is not a local address and this host does not route — dropped`,
      osiLayers: [3],
      frame,
    });
    return;
  }

  if (frame.icmp) {
    if (frame.icmp.type === "echo-request") countIcmpDelivery(device, frame);
    handleIcmpLocal(ctx, device, ingress, frame);
    return;
  }

  if (receiveTrafficTcp(ctx, device, ingress, frame)) return;

  ctx.emit({
    type: "FRAME_DROPPED",
    deviceId: device.id,
    deviceName: device.name,
    interfaceId: ingress.id,
    interfaceName: ingress.name,
    message: `${device.name}: no listener for ${frame.ipv4!.protocol} — dropped`,
    osiLayers: [4],
    frame,
  });
}
