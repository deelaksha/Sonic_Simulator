/**
 * Layer-2 switch forwarding plane (spec §7, §8). Real logical state:
 *   - source MAC learning per VLAN
 *   - known-unicast forwarding, unknown-unicast/broadcast flooding
 *   - 802.1Q ingress classification + egress tag/untag
 * No fake animation — the MAC table is authoritative and drives every decision.
 */
import { Device } from "../models/device";
import { NetInterface, ownsIp } from "../models/interface";
import { Frame, cloneFrame } from "../models/packet";
import { BROADCAST_MAC, NULL_MAC, isBroadcast, isMulticast, normalizeMac } from "../models/mac";
import { DOT1Q_BYTES, buildFrame } from "./ethernet";
import { SimContext } from "../engine/context";
import { MacTableRow } from "../engine/events";
import { routerReceive } from "./router";
import { getStpPortState } from "./stp-daemon";
import { allowBridgeEgress, floodVirtual, forwardVirtual, isExtraLocalMac, lagOf, trapToCpu } from "../control/hooks";
import { buildArpReply } from "./arp";
import { echoPayload, ICMP_ECHO_TOTAL } from "./icmp";
import { IPV4_HEADER_BYTES } from "./ipv4";

/** Snapshot the MAC table with port NAMES for the inspector (spec §7). */
function macTableSnapshot(sw: Device, highlightMac?: string): MacTableRow[] {
  return sw.macTable.map((e) => ({
    mac: e.mac,
    port: sw.interfaces.find((i) => i.id === e.interfaceId)?.name ?? e.interfaceId,
    vlan: e.vlan,
    isNew: highlightMac !== undefined && normalizeMac(e.mac) === normalizeMac(highlightMac),
  }));
}

/**
 * An Ethernet frame has no TTL: in a layer-2 loop it goes round for ever. The simulator follows
 * one frame through this many switches, then says so and stops.
 */
export const MAX_BRIDGE_HOPS = 16;

/** Determine the internal VLAN a frame belongs to when it enters a port. */
function classifyIngress(iface: NetInterface, frame: Frame): { vid: number | null; drop?: string } {
  const cfg = iface.vlan;
  if (cfg.mode === "access") {
    // VLAN ID 0 is a priority tag, not a VLAN (802.1Q §6.9.1); the port's own VLAN is accepted tagged too.
    if (frame.vlan && frame.vlan.vlanId !== 0 && frame.vlan.vlanId !== cfg.accessVlan) return { vid: null, drop: "tagged frame arrived on access port" };
    return { vid: cfg.accessVlan };
  }
  // trunk
  if (frame.vlan && frame.vlan.vlanId !== 0) {
    if (!cfg.allowedVlans.includes(frame.vlan.vlanId)) {
      return { vid: null, drop: `VLAN ${frame.vlan.vlanId} not allowed on trunk` };
    }
    return { vid: frame.vlan.vlanId };
  }
  if (!cfg.allowedVlans.includes(cfg.nativeVlan)) return { vid: null, drop: `untagged frame, VLAN ${cfg.nativeVlan} not allowed on trunk` };
  return { vid: cfg.nativeVlan };
}

/** Does this port carry the given VLAN (and is it usable)? */
/** A logical interface that is a bridge port (a PortChannel); other logical ifaces are L3. */
function isBridgeLogical(iface: NetInterface): boolean {
  return iface.logical === true && /^PortChannel\d+$/.test(iface.name);
}

function participates(sw: Device, iface: NetInterface, vid: number): boolean {
  if (iface.management || (iface.logical && !isBridgeLogical(iface))) return false; // mgmt + SVIs/loopbacks are not bridge ports
  if (lagOf(sw, iface) !== undefined) return false; // LAG members are represented by their PortChannel
  if (iface.operState !== "up" || iface.adminState !== "up") return false;
  if (iface.ipv4.length && !iface.logical) return false; // a routed port is not in the bridge
  if (iface.vlan.mode === "access") return iface.vlan.accessVlan === vid;
  return iface.vlan.allowedVlans.includes(vid);
}

/** Produce the frame as it should leave a given egress port (tag/untag). */
function egressFrame(frame: Frame, egress: NetInterface, vid: number, bridged = true): Frame {
  const out = cloneFrame(frame);
  if (bridged) {
    out.meta.forwarded = true; // transit frame, not sent by the switch CPU
    out.meta.bridgeHops = (out.meta.bridgeHops ?? 0) + 1;
  }
  const cfg = egress.vlan;
  const wasTagged = !!out.vlan;

  if (cfg.mode === "access" || vid === cfg.nativeVlan) {
    // Untagged on the wire.
    if (out.vlan) {
      delete out.vlan;
      out.meta.sizeBytes = Math.max(64, out.meta.sizeBytes - DOT1Q_BYTES);
    }
  } else {
    // Tagged on the wire.
    out.vlan = { vlanId: vid, priority: out.vlan?.priority ?? 0 };
    if (!wasTagged) out.meta.sizeBytes += DOT1Q_BYTES;
  }
  return out;
}

export function switchForward(
  ctx: SimContext,
  sw: Device,
  ingress: NetInterface,
  frame: Frame,
): void {
  const { vid, drop } = classifyIngress(ingress, frame);

  // --- STP Port State Check ---
  if (getStpPortState(sw, ingress.id, ctx.state, vid ?? undefined) === "BLOCKING") {
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: sw.id,
      deviceName: sw.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${sw.name}: dropped frame on ${ingress.name} (STP port in BLOCKING state)`,
      osiLayers: [2],
      frame,
    });
    return;
  }

  if (vid === null) {
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: sw.id,
      deviceName: sw.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${sw.name}: dropped frame on ${ingress.name} (${drop})`,
      osiLayers: [2],
      frame,
    });
    return;
  }

  // --- Source MAC learning ---
  const src = normalizeMac(frame.ethernet.srcMac);
  if (!isBroadcast(src) && !isMulticast(src) && src !== NULL_MAC) {
    const existing = sw.macTable.find((e) => normalizeMac(e.mac) === src && e.vlan === vid);
    if (existing) existing.lastSeenMs = ctx.wallNow();
    if (!existing) {
      sw.macTable.push({ mac: src, interfaceId: ingress.id, vlan: vid, lastSeenMs: ctx.wallNow() });
      ctx.emit({
        type: "MAC_LEARNED",
        deviceId: sw.id,
        deviceName: sw.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: `${sw.name}: learned ${src} on ${ingress.name} (VLAN ${vid})`,
        osiLayers: [2],
        detail: {
          kind: "mac-learn",
          ingressInterface: ingress.name,
          sourceMac: src,
          vlan: vid,
          moved: false,
          macTable: macTableSnapshot(sw, src),
        },
      });
    } else if (existing.interfaceId !== ingress.id && !existing.static) {
      existing.interfaceId = ingress.id; // MAC moved to a new port
      ctx.emit({
        type: "MAC_LEARNED",
        deviceId: sw.id,
        deviceName: sw.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: `${sw.name}: ${src} moved to ${ingress.name} (VLAN ${vid})`,
        osiLayers: [2],
        detail: {
          kind: "mac-learn",
          ingressInterface: ingress.name,
          sourceMac: src,
          vlan: vid,
          moved: true,
          macTable: macTableSnapshot(sw, src),
        },
      });
    }
  }

  // --- Switch CPU (SVI): frames for the VlanN router MAC are punted to the
  // switch's own IP stack; broadcasts are punted AND flooded (kernel Bridge). ---
  const svi = sviFor(sw, vid);
  if (svi) {
    const dstMac = frame.ethernet.dstMac;
    if (normalizeMac(dstMac) === normalizeMac(svi.mac) || isExtraLocalMac(sw, svi, dstMac)) {
      punt(ctx, sw, svi, frame);
      return;
    }
    // Broadcast and multicast (ARP, OSPF 224.0.0.5, …) reach the CPU and are flooded.
    if (isBroadcast(dstMac) || isMulticast(dstMac)) punt(ctx, sw, svi, frame);
  } else if (vid === 1) {
    // In-band switch CPU fallback for default untagged VLAN 1:
    // If a connected front-panel device pings the switch's IP (e.g. 192.168.100.1),
    // allow the switch CPU to respond to ARP and ICMP Echo directly on the ingress port.
    const dstMac = frame.ethernet.dstMac;
    const isArpForSwitch = frame.arp?.op === "request" && sw.interfaces.some((i) => ownsIp(i, frame.arp!.targetIp));
    const isIpForSwitch = frame.ipv4 && sw.interfaces.some((i) => ownsIp(i, frame.ipv4!.dstIp));

    if (isArpForSwitch && trapToCpu(ctx, sw, ingress, frame)) {
      const reply = buildArpReply(ingress.mac, frame.arp!.targetIp, frame.arp!.senderMac, frame.arp!.senderIp);
      ctx.emit({
        type: "ARP_REPLY",
        deviceId: sw.id,
        deviceName: sw.name,
        interfaceId: ingress.id,
        interfaceName: ingress.name,
        message: `${sw.name}: ${frame.arp!.targetIp} is-at ${ingress.mac} → ${frame.arp!.senderIp}`,
        osiLayers: [2],
        frame: reply,
      });
      ctx.transmit(sw.id, ingress.id, reply);
    } else if (frame.ipv4 && isIpForSwitch && normalizeMac(dstMac) === normalizeMac(ingress.mac)) {
      if (frame.icmp?.type === "echo-request") {
        if (!trapToCpu(ctx, sw, ingress, frame)) return;
        const replyIcmp = echoPayload("echo-reply", frame.icmp.identifier, frame.icmp.sequence);
        ctx.emit({
          type: "ICMP_ECHO_REPLY",
          deviceId: sw.id,
          deviceName: sw.name,
          interfaceId: ingress.id,
          interfaceName: ingress.name,
          message: `${sw.name}: echo request from ${frame.ipv4.srcIp} → sending echo reply`,
          osiLayers: [3],
        });
        const replyFrame = buildFrame(
          {
            srcMac: ingress.mac,
            dstMac: frame.ethernet.srcMac,
            etherType: "IPv4",
            payloadBytes: ICMP_ECHO_TOTAL + IPV4_HEADER_BYTES,
            summary: `ICMP echo reply id ${frame.icmp.identifier} seq ${frame.icmp.sequence}`,
          },
          {
            ipv4: {
              srcIp: frame.ipv4.dstIp,
              dstIp: frame.ipv4.srcIp,
              ttl: 64,
              protocol: "ICMP",
              identification: frame.icmp.identifier,
            },
            icmp: replyIcmp,
          },
        );
        ctx.transmit(sw.id, ingress.id, replyFrame);
        return;
      }
    }
  }

  if ((frame.meta.bridgeHops ?? 0) >= MAX_BRIDGE_HOPS) {
    ctx.emit({
      type: "FRAME_DROPPED",
      deviceId: sw.id,
      deviceName: sw.name,
      interfaceId: ingress.id,
      interfaceName: ingress.name,
      message: `${sw.name}: layer-2 loop in VLAN ${vid}: this frame has crossed ${MAX_BRIDGE_HOPS} switches and would go round for ever (broadcast storm). The simulator stops following it here`,
      osiLayers: [2],
      frame,
    });
    return;
  }
  forwardInVlan(ctx, sw, ingress, vid, frame);
}

/** A switch's SVI (logical `VlanN` interface) for a VLAN, if configured and up. */
export function sviFor(sw: Device, vid: number): NetInterface | undefined {
  return sw.interfaces.find((i) => i.logical && i.name === `Vlan${vid}` && i.adminState === "up");
}

/** VLAN id of a switch SVI interface (`Vlan100` → 100), or null. */
export function sviVlanId(iface: NetInterface): number | null {
  const m = iface.logical ? /^Vlan(\d+)$/.exec(iface.name) : null;
  return m ? Number(m[1]) : null;
}

function punt(ctx: SimContext, sw: Device, svi: NetInterface, frame: Frame): void {
  const untagged = cloneFrame(frame);
  if (untagged.vlan) {
    delete untagged.vlan;
    untagged.meta.sizeBytes = Math.max(64, untagged.meta.sizeBytes - DOT1Q_BYTES);
  }
  svi.statistics.rxFrames += 1;
  svi.statistics.rxBytes += untagged.meta.sizeBytes;
  ctx.capture(sw.id, svi.id, "rx", untagged);
  // The SVI is an L3 interface: answer ARP/ping for its address, route the rest.
  routerReceive(ctx, sw, svi, untagged);
}

/**
 * Frame originated by the switch CPU out of an SVI: the kernel Bridge delivers
 * it into the VLAN (MAC-table lookup / flood, egress tag rules) with no ingress port.
 */
export function switchInject(ctx: SimContext, sw: Device, vid: number, frame: Frame): void {
  forwardInVlan(ctx, sw, null, vid, frame);
}

/**
 * Frame arriving from a virtual bridge port (e.g. a VXLAN tunnel, id "vtep:<ip>"):
 * learn the source MAC on that virtual port and forward it within the VLAN.
 */
export function bridgeInput(ctx: SimContext, sw: Device, virtualId: string, vid: number, frame: Frame): void {
  const src = normalizeMac(frame.ethernet.srcMac);
  if (!isBroadcast(src) && !isMulticast(src) && src !== NULL_MAC) {
    const existing = sw.macTable.find((e) => normalizeMac(e.mac) === src && e.vlan === vid);
    if (!existing) sw.macTable.push({ mac: src, interfaceId: virtualId, vlan: vid, lastSeenMs: ctx.wallNow() });
    else if (!existing.static) {
      existing.interfaceId = virtualId;
      existing.lastSeenMs = ctx.wallNow();
    }
  }
  const svi = sviFor(sw, vid);
  if (svi) {
    const dstMac = frame.ethernet.dstMac;
    if (normalizeMac(dstMac) === normalizeMac(svi.mac) || isExtraLocalMac(sw, svi, dstMac)) {
      punt(ctx, sw, svi, frame);
      return;
    }
    if (isBroadcast(dstMac) || isMulticast(dstMac)) punt(ctx, sw, svi, frame);
  }
  forwardInVlan(ctx, sw, null, vid, frame, virtualId);
}

function forwardInVlan(ctx: SimContext, sw: Device, ingress: NetInterface | null, vid: number, frame: Frame, virtualIngress?: string): void {
  const src = frame.ethernet.srcMac;
  const at = ingress ?? sviFor(sw, vid);
  const ingressId = ingress?.id ?? virtualIngress ?? null;
  // --- Destination lookup ---
  const dst = frame.ethernet.dstMac;
  const candidates = sw.interfaces.filter(
    (i) =>
      i.id !== ingress?.id &&
      participates(sw, i, vid) &&
      getStpPortState(sw, i.id, ctx.state, vid) !== "BLOCKING" &&
      allowBridgeEgress(ctx, sw, ingressId, i, vid, frame),
  );
  const broadcast = isBroadcast(dst) || isMulticast(dst);
  // intfsorch.cpp setIntfProxyArp: the ASIC does not flood in a VLAN with proxy ARP (the kernel bridge still does).
  const noFlood = !!ingress && !!sviFor(sw, vid)?.proxyArp;
  const normDst = normalizeMac(dst);
  const known = broadcast ? undefined : sw.macTable.find((e) => normalizeMac(e.mac) === normDst && e.vlan === vid);

  let egressPorts: NetInterface[];
  if (broadcast || !known) {
    egressPorts = noFlood ? [] : candidates;
    const reason = broadcast ? (dst === BROADCAST_MAC ? "broadcast" : "multicast") : "unknown unicast";
    ctx.emit({
      type: "FRAME_FLOODED",
      deviceId: sw.id,
      deviceName: sw.name,
      interfaceId: at?.id,
      interfaceName: at?.name,
      message:
        egressPorts.length > 0
          ? `${sw.name}: flood (${reason}) → ${egressPorts.map((p) => p.name).join(", ")} [VLAN ${vid}]`
          : noFlood
            ? `${sw.name}: ${reason} not flooded: VLAN ${vid} has proxy ARP`
            : `${sw.name}: ${reason} but no other ports in VLAN ${vid}`,
      osiLayers: [2],
      frame,
      detail: {
        kind: "mac-lookup",
        ingressInterface: at?.name ?? "CPU",
        sourceMac: src,
        destinationMac: dst,
        vlan: vid,
        result: broadcast ? (dst === BROADCAST_MAC ? "broadcast" : "multicast") : "unknown-unicast",
        action: "flood",
        outputInterfaces: egressPorts.map((p) => p.name),
        macTable: macTableSnapshot(sw),
      },
    });
  } else {
    const port = sw.interfaces.find((i) => i.id === known.interfaceId);
    // A MAC learned behind a virtual port (VXLAN tunnel): hand it to that port's owner.
    if (!port && known.interfaceId !== virtualIngress && forwardVirtual(ctx, sw, known.interfaceId, vid, frame)) return;
    const why = !port
      ? "its port no longer exists"
      : port.id === ingress?.id
        ? "known on ingress port"
        : port.adminState !== "up" || port.operState !== "up"
          ? `known on ${port.name}, and ${port.name} is down`
          : !participates(sw, port, vid)
            ? `known on ${port.name}, which is not in VLAN ${vid}`
            : getStpPortState(sw, port.id, ctx.state, vid) === "BLOCKING"
              ? `known on ${port.name} (STP port in BLOCKING state)`
              : !allowBridgeEgress(ctx, sw, ingressId, port, vid, frame)
                ? `known on ${port.name}, isolated from the ingress port`
                : undefined;
    if (!port || why) {
      ctx.emit({
        type: "FRAME_DROPPED",
        deviceId: sw.id,
        deviceName: sw.name,
        interfaceId: at?.id,
        interfaceName: at?.name,
        message: `${sw.name}: ${dst} ${why} — not forwarded`,
        osiLayers: [2],
        frame,
      });
      return;
    }
    egressPorts = [port];
    ctx.emit({
      type: "FRAME_FORWARDED",
      deviceId: sw.id,
      deviceName: sw.name,
      interfaceId: port.id,
      interfaceName: port.name,
      message: `${sw.name}: forward ${dst} → ${port.name} [VLAN ${vid}]`,
      osiLayers: [2],
      frame,
      detail: {
        kind: "mac-lookup",
        ingressInterface: at?.name ?? "CPU",
        sourceMac: src,
        destinationMac: dst,
        vlan: vid,
        result: "found",
        action: "forward",
        outputInterfaces: [port.name],
        macTable: macTableSnapshot(sw),
      },
    });
  }

  const bridged = ingress !== null || virtualIngress !== undefined; // null ingress = CPU via SVI
  for (const port of egressPorts) {
    ctx.transmit(sw.id, port.id, egressFrame(frame, port, vid, bridged));
  }
  // Broadcast / unknown unicast also go to virtual ports (remote VTEPs).
  if ((broadcast || !known) && !noFlood) floodVirtual(ctx, sw, ingressId, vid, frame);
}
