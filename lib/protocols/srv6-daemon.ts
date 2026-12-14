/**
 * SRv6 endpoint behaviours (RFC 8986 §4, RFC 9800 §4 NEXT-CSID): what the switch does with
 * an IPv6 packet whose destination matches one of its SIDs (ASIC_DB MY_SID_ENTRY).
 *
 *  uN     more SIDs behind this one in the address: shift them forward and route again.
 *         Address used up: take the next segment of the SRH (the last one removes the SRH,
 *         PSP) or, without one, decapsulate the inner packet (USD) into the default VRF.
 *  uA     the same, but out of a fixed neighbour instead of a route lookup.
 *  uDT4/uDT6/uDT46  decapsulate and look the inner packet up in a VRF.
 *  The classic End, End.X, End.DT* (locator without `behavior usid`) never shift.
 *
 * Any other destination is plain IPv6: routed, or answered with an ICMPv6 error.
 */
import { SimContext } from "../engine/context";
import { nextFrameId } from "../engine/ids";
import { Device, isRouter, isSwitch } from "../models/device";
import { featureState } from "../models/feature-state";
import { NetInterface, ownsIp, ownsIp6 } from "../models/interface";
import { formatIpv6, ipv6Bytes, parseIpv6, prefixMask6 } from "../models/ipv6";
import { mtuOf } from "../models/mtu";
import { Frame, cloneFrame } from "../models/packet";
import { DEFAULT_VRF, vrfOf } from "../models/vrf";
import { registerDaemon } from "../control/daemon";
import { wireLength } from "../sflow/wire";
import { pollConfig } from "./flex-counters";
import { isOwnAddress6, registerV6Receiver, resolveNdp, routerReceiveV6 } from "./ipv6";
import { routerReceive } from "./router";
import { frameOf, keepInner, packetBytes } from "./srv6";
import { MySid, matchSid } from "./srv6-config";
import { NH, parseSrh, tunnelParts } from "./srv6-wire";

export const SRV6_RUNTIME = "srv6-rt";
export type SidCounters = Record<string, { packets: number; bytes: number }>;

/** The argument (next SIDs) of a micro-SID address moved up to just behind the block. */
export function shiftSid(dst: string, s: Pick<MySid, "block" | "len">): string | undefined {
  const a = parseIpv6(dst)!;
  const arg = a & ~prefixMask6(s.len) & ((1n << 128n) - 1n);
  return arg ? formatIpv6((a & prefixMask6(s.block)) | (arg << BigInt(s.len - s.block))) : undefined;
}

function receive(ctx: SimContext, d: Device, ingress: NetInterface, frame: Frame): boolean {
  if (!isSwitch(d.type) && !isRouter(d.type)) return false;
  const dst = frame.ipv6!.dstIp;
  const sid = matchSid(d, dst);
  if (!sid || vrfOf(d, ingress) !== DEFAULT_VRF || isOwnAddress6(d, dst)) return false;
  // The chip counts per SID only while `counterpoll srv6` is enabled (orchagent creates the counters then).
  if (pollConfig(d, "srv6").enabled) {
    const c = (featureState<SidCounters>(d, SRV6_RUNTIME, () => ({}))[sid.prefix] ??= { packets: 0, bytes: 0 });
    c.packets++;
    c.bytes += wireLength(frame);
  }

  const name = `${sid.usid ? sid.behavior : sid.action} ${sid.prefix}`;
  const say = (type: "FRAME_DROPPED" | "FRAME_FORWARDED", text: string, f: Frame) =>
    ctx.emit({ type, deviceId: d.id, deviceName: d.name, interfaceId: ingress.id, interfaceName: ingress.name, message: `${d.name}: SRv6 SID ${name}: ${text}`, osiLayers: [3], frame: f });
  const drop = (why: string) => (say("FRAME_DROPPED", `${why} — dropped`, frame), true);

  const p = packetBytes(frame);
  const srh = p[6] === NH.ROUTING ? parseSrh(p, 40) : undefined;
  if (p[6] === NH.ROUTING && !srh) return drop("malformed routing header");
  const left = srh?.segmentsLeft ?? 0;
  const inner = { proto: srh ? srh.nextHeader : p[6], bytes: p.slice(40 + (srh?.length ?? 0)) };
  const isIp = inner.proto === NH.IPV4 || inner.proto === NH.IPV6;

  if (sid.behavior === "uN" || sid.behavior === "uA") {
    const next = sid.usid ? shiftSid(dst, sid) : undefined;
    if (next || left) {
      const to = next ?? srh!.segments[srh!.segments.length - left];
      const popped = !next && left === 1;
      const q = popped ? [...p.slice(0, 40), ...inner.bytes] : p;
      if (!next) q[43] = popped ? q[43] : left - 1;
      if (popped) {
        q[6] = srh!.nextHeader;
        [q[4], q[5]] = [inner.bytes.length >> 8, inner.bytes.length & 0xff];
      }
      q.splice(24, 16, ...ipv6Bytes(to));
      keepInner(frame.rawL3, q);
      const out: Frame = { ...frame, id: nextFrameId(), ipv6: { ...frame.ipv6!, dstIp: to, nextHeader: "OTHER" }, rawL3: q, meta: { ...frame.meta, summary: frame.meta.summary.replace(dst, to), sizeBytes: frame.meta.sizeBytes - p.length + q.length } };
      say("FRAME_FORWARDED", `${next ? "next SID in the address" : `segment ${srh!.segments.length - left + 1} of ${srh!.segments.length}${popped ? ", last one: SRH removed" : ""}`} → ${to}`, out);
      if (sid.behavior === "uA") return toNeighbour(ctx, d, sid, out, drop);
      routerReceiveV6(ctx, d, ingress, out);
      return true;
    }
    if (!isIp) return drop("last SID, and there is no IP packet inside");
  } else {
    if (left) return drop(`${left} segments left, but this SID must be the last`);
    if (sid.behavior === "uDT4" ? inner.proto !== NH.IPV4 : sid.behavior === "uDT6" ? inner.proto !== NH.IPV6 : !isIp) return drop(`next header ${inner.proto} cannot be decapsulated by it`);
  }

  const f = frameOf(inner.bytes, frame.rawL3);
  if (sid.dscp !== "pipe") copyTrafficClass(p, f);
  f.meta.packetId = frame.meta.packetId;
  if (sid.behavior === "uA") {
    say("FRAME_FORWARDED", `decapsulated ${f.meta.summary}`, f);
    return toNeighbour(ctx, d, sid, f, drop);
  }
  // The lookup in the VRF needs an interface of it; its choice decides only who answers with ICMP errors.
  const vrf = sid.vrf ?? DEFAULT_VRF;
  const members = d.interfaces.filter((i) => !i.management && vrfOf(d, i) === vrf && i.adminState === "up");
  const at =
    members.find((i) => (f.ipv4 ? ownsIp(i, f.ipv4.dstIp) : ownsIp6(i, f.ipv6!.dstIp))) ??
    (vrf === DEFAULT_VRF ? ingress : members.find((i) => i.operState === "up" && (f.ipv4 ? i.ipv4 : i.ipv6).length) ?? members[0]);
  if (!at) return drop(`VRF ${vrf} has no interface`);
  f.ethernet = { ...f.ethernet, srcMac: frame.ethernet.srcMac, dstMac: at.mac };
  say("FRAME_FORWARDED", `decapsulated ${f.meta.summary} → VRF ${vrf}`, f);
  routerReceive(ctx, d, at, f);
  return true;
}

/** Uniform DSCP model: the inner packet takes the DSCP of the outer one (the ECN bits stay). */
function copyTrafficClass(outer: number[], f: Frame): void {
  const dscp = ((outer[0] & 0x0f) << 2) | (outer[1] >> 6);
  const raw = f.rawL3!;
  if (f.ipv4) {
    if ((f.ipv4.dscp ?? 0) === dscp) return;
    f.ipv4 = { ...f.ipv4, dscp };
    f.rawL3 = [raw[0], (dscp << 2) | (raw[1] & 3), ...raw.slice(2)];
  } else f.rawL3 = [0x60 | (dscp >> 2), ((dscp & 3) << 6) | (raw[1] & 0x3f), ...raw.slice(2)];
}

/** uA / End.X: out to the neighbour of the SID, without a route lookup. */
function toNeighbour(ctx: SimContext, d: Device, sid: MySid, f: Frame, drop: (why: string) => boolean): boolean {
  const iface = d.interfaces.find((i) => i.name === sid.iface)!;
  const ttl = (f.ipv4?.ttl ?? f.ipv6!.hopLimit) - 1;
  if (ttl <= 0) return drop("hop limit exceeded");
  if (f.rawL3!.length > mtuOf(d, iface)) return drop(`packet of ${f.rawL3!.length} bytes does not fit MTU ${mtuOf(d, iface)}`);
  const mac = resolveNdp(ctx, d, iface, sid.nexthop!);
  if (!mac) return drop(`neighbour ${sid.nexthop} does not answer (ndp-failed)`);
  const out: Frame = { ...cloneFrame(f), id: nextFrameId(), rawL3: f.rawL3, ethernet: { ...f.ethernet, srcMac: iface.mac, dstMac: mac } };
  if (out.ipv4) out.ipv4.ttl = ttl;
  else out.ipv6!.hopLimit = ttl;
  delete out.vlan;
  out.meta.forwarded = true;
  ctx.transmit(d.id, iface.id, out);
  return true;
}

function innerText(f: Frame): string {
  const ip = f.ipv4 ?? f.ipv6!;
  const l4 = f.udp ?? f.tcp;
  const port = (p?: number) => (p === undefined ? "" : `.${p}`);
  const len = packetBytes(f).length - (f.ipv4 ? 20 : 40);
  const ic = f.icmp ?? f.icmp6;
  const what = ic ? `${f.icmp ? "ICMP" : "ICMP6,"} ${ic.type.replace("-", " ")}, id ${ic.identifier}, seq ${ic.sequence}, length ${len}` : f.udp ? `UDP, length ${f.udp.length - 8}` : f.tcp ? `Flags [${f.tcp.flags.join(",")}]` : `length ${len}`;
  return `${f.ipv4 ? "IP" : "IP6"} ${ip.srcIp}${port(l4?.srcPort)} > ${ip.dstIp}${port(l4?.dstPort)}: ${what}`;
}

registerV6Receiver("srv6", receive);
registerDaemon({
  id: "srv6",
  describe(frame) {
    const p = frame.ipv6 && tunnelParts(frame.rawL3);
    if (!p) return undefined;
    const rt = p.srh ? `srcrt (len=${p.srh.length / 8 - 1}, type=4, segleft=${p.srh.segmentsLeft}, ${[...p.srh.segments].reverse().map((s, i) => `[${i}]${s}`).join(", ")}) ` : "";
    return `IP6 ${frame.ipv6!.srcIp} > ${frame.ipv6!.dstIp}: ${rt}${p.inner ? innerText(p.inner) : `next-header ${p.proto}`}`;
  },
});
