/**
 * Data-plane engine: walks one representative packet (× count) through the
 * simulated ASIC pipeline, in the vendor profile's stage order, using ONLY the
 * hardware tables (HW_*). Hardware-forwarded traffic never touches the CPU;
 * trapped / copied / sampled packets take the PCIe → driver → kernel path.
 */
import { FaultId, FrameInfo, PacketSpec } from "./types";
import type { IngressStage } from "./vendors";
import { Ctx, fdbLearnFlow, frrRoute, localAddrs, neighLearnFlow, pollCounters } from "./pipeline";
import { SimState, getRow, inPrefix, isBroadcast, isLinkLocalMac, isMulticastMac, isV6, keysOf, networkOf, normMac, observe, setRow } from "./state";
import { CABLED } from "./catalog";

type Ctrl = "lldp" | "arp-req" | "arp-reply" | "nd" | "bgp" | "ospf" | "vxlan" | undefined;

interface Egress {
  port: string;
  tagged: boolean;
  vid?: number;
  rewrite: string;
  /** header changes on the wire at this egress (tag, VXLAN outer) */
  frame?: Partial<FrameInfo>;
}

interface PC {
  inPort: string;
  logicalIn: string;
  vid?: number;
  l3: boolean;
  ctrl: Ctrl;
  smac: string;
  dmac: string;
  ttl: number;
  egress: Egress[];
  flood: boolean;
  cpu?: { action: "trap" | "copy"; trap: string; queue: string; why: string };
  drop?: { stage: string; reason: string; fault?: FaultId };
  tc: number;
  learned?: { vid: number; mac: string; port: string; wrong: boolean };
  fromVtep?: string;
  neighTarget?: { ip: string; rif: string };
  /** L3 header rewrite applied to every egress copy */
  rw?: Partial<FrameInfo>;
}

export interface PacketResult {
  decision: "forwarded" | "flooded" | "dropped" | "trapped" | "forwarded+copied" | "flooded+copied";
  egress: string[];
  drops: number;
  dropReason?: string;
  cpu?: string;
  sampled: number;
  summary: string;
}

/** SONiC copp_cfg.json-style default trap groups (illustrative). */
export const DEFAULT_TRAPS: Record<string, { action: "trap" | "copy"; queue: number }> = {
  lldp: { action: "trap", queue: 4 },
  lacp: { action: "trap", queue: 4 },
  bgp: { action: "trap", queue: 4 },
  bgpv6: { action: "trap", queue: 4 },
  ospf: { action: "trap", queue: 4 },
  arp_request: { action: "copy", queue: 4 },
  arp_response: { action: "copy", queue: 4 },
  ipv6_neighbor_discovery: { action: "copy", queue: 4 },
  ip2me: { action: "trap", queue: 1 },
  samplepacket: { action: "trap", queue: 2 },
  ttl_error: { action: "trap", queue: 0 },
};

const DSCP_TC: Record<number, number> = { 46: 5, 48: 6, 56: 7, 34: 4, 32: 4, 26: 3, 24: 3, 18: 2, 16: 2, 10: 1, 8: 1 };
const asicStage = (s: IngressStage) => `a_${s}`;

export function describe(p: PacketSpec): string {
  const tag = p.tagged ? ` 802.1Q vid ${p.vlan}` : "";
  switch (p.protocol) {
    case "lldp":
      return `LLDP ${p.srcMac} → 01:80:c2:00:00:0e`;
    case "arp-request":
      return `ARP who-has ${p.dstIp} tell ${p.srcIp}${tag}`;
    case "arp-reply":
      return `ARP ${p.srcIp} is-at ${p.srcMac}${tag}`;
    case "ipv6-ns":
      return `ICMPv6 NS who-has ${p.dstIp} (from ${p.srcIp})${tag}`;
    case "bgp":
      return `BGP UPDATE ${p.srcIp} → ${p.dstIp} (NLRI ${p.bgpPrefix})`;
    case "ospf":
      return `OSPF Hello ${p.srcIp} → 224.0.0.5`;
    case "vxlan":
      return `VXLAN ${p.srcIp} → ${p.dstIp} VNI ${p.vni} [${p.innerSrcMac} → ${p.innerDstMac}]`;
    case "l2":
      return `Ethernet ${p.srcMac} → ${p.dstMac}${tag}`;
    default:
      return `${p.protocol.toUpperCase()} ${p.srcIp} → ${p.dstIp}${p.protocol === "tcp" || p.protocol === "udp" ? ` dport ${p.l4Dst}` : ""}${tag}`;
  }
}

const SPORT = 49152;

/** The frame exactly as it arrives on the ingress wire. */
export function frameOf(p: PacketSpec): FrameInfo {
  const base = { srcMac: normMac(p.srcMac), dstMac: normMac(p.dstMac), vlan: p.tagged ? p.vlan : undefined, len: p.size };
  const ip = (proto: FrameInfo["proto"], info: string, extra: Partial<FrameInfo> = {}): FrameInfo => ({
    ...base,
    ethertype: isV6(p.dstIp) ? "IPv6" : "IPv4",
    srcIp: p.srcIp,
    dstIp: p.dstIp,
    ttl: p.ttl,
    dscp: p.dscp,
    proto,
    info,
    ...extra,
  });
  switch (p.protocol) {
    case "lldp":
      return { ...base, dstMac: "01:80:c2:00:00:0e", vlan: undefined, ethertype: "LLDP", info: `LLDP, length ${p.size - 14}: chassis ${normMac(p.srcMac)}` };
    case "arp-request":
      return { ...base, ethertype: "ARP", srcIp: p.srcIp, dstIp: p.dstIp, info: `ARP, Request who-has ${p.dstIp} tell ${p.srcIp}, length 46` };
    case "arp-reply":
      return { ...base, ethertype: "ARP", srcIp: p.srcIp, dstIp: p.dstIp, info: `ARP, Reply ${p.srcIp} is-at ${normMac(p.srcMac)}, length 46` };
    case "ipv6-ns":
      return ip("icmp6", `ICMP6, neighbor solicitation, who has ${p.dstIp}, length 32`, { ethertype: "IPv6", ttl: 255 });
    case "icmpv6":
      return ip("icmp6", `ICMP6, echo request, id 1, seq 1, length ${p.size - 54}`, { ethertype: "IPv6" });
    case "icmp":
      return ip("icmp", `ICMP echo request, id 1, seq 1, length ${p.size - 34}`);
    case "tcp":
      return ip("tcp", `Flags [S], seq 1000, win 64240, length 0`, { l4Dst: p.l4Dst });
    case "udp":
      return ip("udp", `UDP, length ${p.size - 42}`, { l4Dst: p.l4Dst });
    case "bgp":
      return ip("tcp", `Flags [P.], length ${p.size - 54}: BGP, UPDATE Message, NLRI ${p.bgpPrefix}`, { l4Dst: 179 });
    case "ospf":
      return ip("ospf", `OSPFv2, Hello, length 44`, { dstIp: "224.0.0.5", dstMac: "01:00:5e:00:00:05" });
    case "vxlan":
      return ip("udp", `VXLAN, flags [I] (0x08), vni ${p.vni}`, {
        l4Dst: 4789,
        vxlan: { srcIp: p.srcIp, dstIp: p.dstIp, vni: p.vni, inner: `${normMac(p.innerSrcMac)} > ${normMac(p.innerDstMac)}` },
      });
    case "l2":
      return { ...base, ethertype: "Ethernet", info: `ethertype Unknown (0x88b5), length ${p.size}` };
  }
}

/** SPAN: copy what a mirrored port sends/receives onto the analyzer (destination) port. */
function mirrorCopy(st: SimState, port: string, dir: "rx" | "tx", frame: FrameInfo, count: number): void {
  for (const k of keysOf(st, "HW_MIRROR")) {
    const m = getRow(st, "HW_MIRROR", k)!;
    if (m.src !== port || (m.direction !== "both" && m.direction !== dir)) continue;
    if (getRow(st, "HW_PORT", m.dst)?.oper !== "up") continue;
    observe(st, "span", "tx", m.dst, frame, count);
    const c = st.counters.ports[m.dst];
    if (c) {
      c.txPkts += count;
      c.txBytes += count * frame.len;
    }
  }
}

export function injectPacket(ctx: Ctx, spec: PacketSpec): PacketResult {
  const { st, rec, v, faults } = ctx;
  const N = Math.max(1, Math.floor(spec.count));
  const summary = describe(spec);
  const inHw = getRow(st, "HW_PORT", spec.inPort);
  const pcnt = () => (st.counters.ports[spec.inPort] ??= { rxPkts: 0, txPkts: 0, rxBytes: 0, txBytes: 0, rxDrops: 0, txDrops: 0 });

  if (!inHw || inHw.oper !== "up") {
    rec.step({
      kind: "error",
      title: `${spec.inPort}: link is down — nothing is received`,
      detail: !inHw ? "The port does not exist in hardware (switch not booted)." : inHw.admin !== "up" ? "The port is administratively down (shutdown)." : "No transceiver / cable in this cage, so the SerDes never achieves link.",
      nodes: [`port:${spec.inPort}`],
      asic: ["a_in_serdes"],
    });
    return { decision: "dropped", egress: [], drops: N, dropReason: "ingress link down", sampled: 0, summary };
  }

  const pc: PC = {
    inPort: spec.inPort,
    logicalIn: spec.inPort,
    l3: false,
    ctrl: undefined,
    smac: normMac(spec.protocol === "lldp" ? spec.srcMac : spec.srcMac),
    dmac: normMac(spec.protocol === "lldp" ? "01:80:c2:00:00:0e" : spec.dstMac),
    ttl: spec.ttl,
    egress: [],
    flood: false,
    tc: 0,
  };

  const runt = spec.size < 64;
  const giant = spec.size > 9122;
  rec.step(
    {
      kind: runt || giant ? "error" : "data",
      title: `${N > 1 ? `${N.toLocaleString()} × ` : ""}${spec.size}-byte frame enters ${spec.inPort}`,
      detail: runt
        ? "MAC drops it: frames shorter than 64 bytes are runts (fragments / collisions)."
        : giant
          ? "MAC drops it: larger than the port MTU (9100 + L2 header) — a giant."
          : "SerDes recovers the serial bit stream (CDR, equalisation); PCS decodes 64b/66b and corrects errors with RS-FEC; the MAC checks the FCS and hands the frame to the parser.",
      nodes: [`port:${spec.inPort}`, "phy", "serdes", "macpcs", "asic"],
      asic: ["a_in_serdes", "a_in_mac"],
    },
    () => {
      const c = pcnt();
      c.rxPkts += N;
      c.rxBytes += N * spec.size;
      if (runt || giant) c.rxDrops += N;
      else {
        observe(st, "ingress", "rx", spec.inPort, frameOf(spec), N);
        mirrorCopy(st, spec.inPort, "rx", frameOf(spec), N);
      }
    },
  );
  if (runt || giant) {
    pollCounters(ctx);
    return { decision: "dropped", egress: [], drops: N, dropReason: runt ? "runt frame" : "frame exceeds MTU", sampled: 0, summary };
  }

  const hw = (db: Parameters<typeof getRow>[1], k: string) => getRow(st, db, k);
  const lagOf = (p: string) => keysOf(st, "HW_LAG").find((k) => k.endsWith(`|${p}`))?.split("|")[0];
  const pvidOf = (m: string) => (m.startsWith("PortChannel") ? hw("HW_LAG", m)?.pvid : hw("HW_PORT", m)?.pvid);
  const routerIps = () => keysOf(st, "HW_ROUTE").filter((k) => hw("HW_ROUTE", k)?.via === "CPU").map((k) => k.split("/")[0]);
  const lpm = (ip: string) => {
    let best: string | undefined;
    for (const k of keysOf(st, "HW_ROUTE")) if (inPrefix(ip, k) && (!best || Number(k.split("/")[1]) > Number(best.split("/")[1]))) best = k;
    return best;
  };
  const trapRow = (type: string) => {
    const installed = hw("HW_TRAP", type);
    return { installed: !!installed && !faults.has("cpu_trap_failure"), action: (installed?.action ?? DEFAULT_TRAPS[type]?.action ?? "trap") as "trap" | "copy", queue: installed?.queue ?? String(DEFAULT_TRAPS[type]?.queue ?? 0) };
  };
  /** Request a CoPP trap. If the trap entry is missing, trap → drop, copy → no copy. */
  const doTrap = (type: string, why: string, stage: string) => {
    const t = trapRow(type);
    if (!t.installed) {
      if (t.action === "trap") pc.drop = { stage, reason: `no CPU trap installed for ${type} — the ASIC drops the control packet`, fault: faults.has("cpu_trap_failure") ? "cpu_trap_failure" : undefined };
      else pc.cpu = undefined;
      return t;
    }
    pc.cpu = { action: t.action, trap: type, queue: t.queue, why };
    return t;
  };
  const resolveMember = (m: string): string | undefined => {
    if (!m.startsWith("PortChannel")) return hw("HW_PORT", m)?.oper === "up" ? m : undefined;
    const act = keysOf(st, "HW_LAG", `${m}|`)
      .filter((k) => hw("HW_LAG", k)?.egress === "enabled" && hw("HW_PORT", k.split("|")[1])?.oper === "up")
      .map((k) => k.split("|")[1]);
    if (!act.length) return undefined;
    const h = [...(pc.smac + pc.dmac)].reduce((a, ch) => a + ch.charCodeAt(0), 0);
    return act[h % act.length];
  };
  const underlay = (remote: string): { port: string; rewrite: string } | string => {
    const r = lpm(remote);
    if (!r) return `no underlay route to VTEP ${remote}`;
    const via = hw("HW_ROUTE", r)!.via;
    const nhIp = via.startsWith("nh:") ? hw("HW_NEIGH", `nh|${via.slice(3)}`)?.ip ?? remote : remote;
    const n = hw("HW_NEIGH", nhIp);
    if (!n) return `underlay next hop ${nhIp} unresolved`;
    const rif = hw("HW_RIF", n.rif);
    const port = rif?.type === "port" ? rif.port : hw("HW_FDB", `${rif?.vid}|${n.mac}`)?.port;
    if (!port) return `underlay egress for ${nhIp} unknown`;
    const src = hw("HW_TUNNEL", "vtep")?.src ?? "?";
    return { port, rewrite: `VXLAN encap: outer Eth(${st.routerMac} → ${n.mac}) / IPv4 ${src} → ${remote} / UDP 4789 / VXLAN VNI ${hw("HW_TUNNEL", `vlan|${pc.vid}`)?.vni}` };
  };
  const tagRewrite = (vid: number, member: string, routed = false) => {
    const tagged = hw("HW_VLAN", `${vid}|${member}`)?.mode === "tagged";
    const base = tagged ? (spec.tagged && !routed ? `802.1Q tag VID ${vid} kept` : `802.1Q tag VID ${vid} added`) : spec.tagged && !routed ? "802.1Q tag stripped (untagged member)" : "sent untagged";
    return { tagged, rewrite: base };
  };
  const egressTo = (member: string, vid: number, extra = ""): Egress | undefined => {
    if (member.startsWith("VTEP:")) {
      const u = underlay(member.slice(5));
      if (typeof u === "string") {
        pc.drop = { stage: "a_l2", reason: u };
        return undefined;
      }
      const src = hw("HW_TUNNEL", "vtep")?.src ?? "?";
      return { port: u.port, tagged: false, vid, rewrite: u.rewrite, frame: { vxlan: { srcIp: src, dstIp: member.slice(5), vni: Number(hw("HW_TUNNEL", `vlan|${vid}`)?.vni ?? 0), inner: `${pc.smac} > ${pc.dmac}` } } };
    }
    const phys = resolveMember(member);
    if (!phys) return undefined;
    const t = tagRewrite(vid, member, !!extra);
    return { port: phys, tagged: t.tagged, vid, rewrite: `${extra}${t.rewrite}${member !== phys ? ` (via ${member} hash → ${phys})` : ""}`, frame: { vlan: t.tagged ? vid : undefined } };
  };
  const floodTargets = (vid: number) => {
    const out: Egress[] = [];
    for (const k of keysOf(st, "HW_VLAN", `${vid}|`)) {
      const m = k.split("|")[1];
      if (m === pc.logicalIn) continue;
      if (m.startsWith("PortChannel") && hw("HW_LAG", m)?.isolated_from === pc.logicalIn && hw("HW_LAG", m)?.oper === "up") continue; // MC-LAG peer-link isolation
      const e = egressTo(m, vid);
      if (e) out.push(e);
    }
    if (!pc.fromVtep && hw("HW_TUNNEL", `vlan|${vid}`)) {
      const vteps = new Set(keysOf(st, "HW_FDB", `${vid}|`).map((k) => hw("HW_FDB", k)!.port).filter((p) => p.startsWith("VTEP:")));
      for (const r of vteps) {
        const e = egressTo(r, vid);
        if (e) out.push({ ...e, rewrite: `${e.rewrite} (head-end replication)` });
      }
      pc.drop = undefined;
    }
    return out;
  };

  /* ------------------------------------------------------------ stages */

  const stages: Record<IngressStage, () => void> = {
    parser: () => {
      const p = spec.protocol;
      pc.ctrl =
        p === "lldp" || isLinkLocalMac(pc.dmac) ? "lldp" : p === "arp-request" ? "arp-req" : p === "arp-reply" ? "arp-reply" : p === "ipv6-ns" ? "nd" : p === "bgp" ? "bgp" : p === "ospf" ? "ospf" : p === "vxlan" ? "vxlan" : undefined;
      const l3hdr =
        p === "lldp" || p === "l2"
          ? ""
          : p.startsWith("arp")
            ? " / ARP"
            : ` / ${isV6(spec.dstIp) || p === "ipv6-ns" || p === "icmpv6" ? "IPv6" : "IPv4"}(${spec.srcIp} → ${p === "ospf" ? "224.0.0.5" : spec.dstIp}, ttl ${spec.ttl}, dscp ${spec.dscp})${p === "tcp" || p === "bgp" ? ` / TCP dport ${p === "bgp" ? 179 : spec.l4Dst}` : p === "udp" ? ` / UDP dport ${spec.l4Dst}` : p === "vxlan" ? " / UDP 4789 / VXLAN" : ""}`;
      rec.step({
        kind: "data",
        title: "Parser extracts the header fields",
        detail: `Ethernet(${pc.dmac} ← ${pc.smac})${spec.tagged ? ` / 802.1Q(vid ${spec.vlan})` : ""}${l3hdr}. These fields form the lookup keys for every later stage.${pc.ctrl ? ` Recognised as a control/special packet: ${pc.ctrl}.` : ""}`,
        nodes: ["asic"],
        asic: ["a_parser"],
      });
    },
    tunnel: () => {
      if (pc.ctrl !== "vxlan") return;
      if (!hw("HW_TUNNEL", `term|${spec.dstIp}`)) {
        rec.step({ kind: "data", title: "No tunnel termination match", detail: `Outer destination ${spec.dstIp} is not a local VTEP, so the packet is treated as ordinary UDP.`, nodes: ["asic"], asic: ["a_tunnel"] });
        pc.ctrl = undefined;
        return;
      }
      const map = hw("HW_TUNNEL", `vni|${spec.vni}`);
      if (!map) {
        pc.drop = { stage: "a_tunnel", reason: `VNI ${spec.vni} is not mapped to any VLAN` };
        return;
      }
      pc.fromVtep = spec.srcIp;
      pc.vid = Number(map.vlan);
      pc.smac = normMac(spec.innerSrcMac);
      pc.dmac = normMac(spec.innerDstMac);
      rec.step({ kind: "data", title: `VXLAN decap: VNI ${spec.vni} → VLAN ${pc.vid}`, detail: `Outer IP/UDP/VXLAN headers removed (tunnel from VTEP ${spec.srcIp}). The inner frame ${pc.smac} → ${pc.dmac} is bridged in VLAN ${pc.vid}.`, nodes: ["asic"], asic: ["a_tunnel"] });
    },
    vlan: () => {
      if (pc.fromVtep) return;
      const lag = lagOf(spec.inPort);
      if (lag) pc.logicalIn = lag;
      const via = lag ? ` (member of ${lag})` : "";
      if (pc.ctrl === "lldp") {
        rec.step({ kind: "data", title: "VLAN classification skipped (link-local control frame)", detail: "Reserved 01:80:C2:00:00:0x frames are handled per port, not per VLAN.", nodes: ["asic"], asic: ["a_vlan"] });
        return;
      }
      if (spec.tagged) {
        if (!hw("HW_VLAN", String(spec.vlan))) {
          pc.drop = { stage: "a_vlan", reason: `VLAN ${spec.vlan} does not exist in the hardware VLAN table` };
          return;
        }
        if (!hw("HW_VLAN", `${spec.vlan}|${pc.logicalIn}`)) {
          pc.drop = { stage: "a_vlan", reason: `ingress VLAN filter: ${pc.logicalIn} is not a member of VLAN ${spec.vlan} in hardware` };
          return;
        }
        pc.vid = spec.vlan;
        rec.step({ kind: "data", title: `Tagged frame → VLAN ${pc.vid}`, detail: `${spec.inPort}${via} is a member of VLAN ${pc.vid} (ingress filter passed).`, nodes: ["asic"], asic: ["a_vlan"] });
        return;
      }
      const pvid = pvidOf(pc.logicalIn);
      if (pvid && pvid !== "1" && hw("HW_VLAN", pvid) && hw("HW_VLAN", `${pvid}|${pc.logicalIn}`)) {
        pc.vid = Number(pvid);
        rec.step({ kind: "data", title: `Untagged frame → PVID ${pc.vid}`, detail: `${spec.inPort}${via} is an untagged (access) member, so the frame is classified into its port VLAN ${pc.vid}.`, nodes: ["asic"], asic: ["a_vlan"] });
        return;
      }
      if (hw("HW_RIF", pc.logicalIn)) {
        rec.step({ kind: "data", title: "Routed port — no VLAN", detail: `${pc.logicalIn} is an L3 (routed) interface.`, nodes: ["asic"], asic: ["a_vlan"] });
        return;
      }
      pc.drop = {
        stage: "a_vlan",
        reason: pvid && pvid !== "1" ? `PVID ${pvid} is set but ${pc.logicalIn} is not a member of VLAN ${pvid} in hardware` : `untagged frame on ${pc.logicalIn}, which has no access VLAN and is not a routed port`,
      };
    },
    l2: () => {
      if (pc.drop || pc.cpu?.action === "trap") return;
      if (pc.ctrl === "lldp") {
        rec.step({ kind: "data", title: "Never bridged: IEEE reserved multicast", detail: "01:80:C2:00:00:0E is link-local — a bridge must not forward it. Only the trap stage can deliver it (to the CPU).", nodes: ["asic"], asic: ["a_l2"] });
        return;
      }
      const nonIpCtrl = pc.ctrl === "arp-req" || pc.ctrl === "arp-reply" || pc.ctrl === "nd" || pc.ctrl === "ospf";
      if (pc.vid === undefined) {
        if (nonIpCtrl) {
          rec.step({ kind: "data", title: "Routed port: control packet → left to the trap stage", detail: "ARP / ND / OSPF hellos on a routed port are not bridged or routed; CoPP decides whether the CPU gets them.", nodes: ["asic"], asic: ["a_l2"] });
          return;
        }
        if (pc.dmac === st.routerMac) pc.l3 = true;
        else pc.drop = { stage: "a_l2", reason: "routed port: frame is not addressed to the router MAC" };
        if (pc.l3) rec.step({ kind: "data", title: "Routed port: DMAC = router MAC → L3 lookup", detail: "", nodes: ["asic"], asic: ["a_l2"] });
        return;
      }
      const vid = pc.vid;
      let learnTxt = "";
      if (!isMulticastMac(pc.smac)) {
        const key = `${vid}|${pc.smac}`;
        const cur = hw("HW_FDB", key);
        let port = pc.fromVtep ? `VTEP:${pc.fromVtep}` : pc.logicalIn;
        let wrong = false;
        if (faults.has("incorrect_fdb") && !pc.fromVtep) {
          const alt = [...CABLED].find((p) => p !== pc.logicalIn && p !== spec.inPort);
          if (alt) [port, wrong] = [alt, true];
        }
        if (!cur || (cur.port !== port && cur.type !== "static")) {
          setRow(st, "HW_FDB", key, { port, type: "dynamic" });
          pc.learned = { vid, mac: pc.smac, port, wrong };
          learnTxt = cur ? `MAC move: ${pc.smac} ${cur.port} → ${port}. ` : `Learned ${pc.smac} on ${port} (hardware learning). `;
        } else learnTxt = `${pc.smac} already known on ${cur.port}. `;
      }
      if (pc.dmac === st.routerMac && hw("HW_RIF", `Vlan${vid}`)) {
        if (nonIpCtrl) {
          rec.step({ kind: "data", title: "L2: addressed to the router MAC (non-IP control)", detail: `${learnTxt}Not bridged; the trap stage hands it to the CPU.`, nodes: ["asic"], asic: ["a_l2"] });
          return;
        }
        pc.l3 = true;
        rec.step({ kind: "data", title: "L2: DMAC = router MAC on an SVI → route it", detail: `${learnTxt}The destination is the switch's own MAC on Vlan${vid}, so the frame goes to the L3 engine instead of being bridged.`, nodes: ["asic"], asic: ["a_l2"] });
        return;
      }
      let decision: string;
      if (isBroadcast(pc.dmac) || isMulticastMac(pc.dmac)) {
        pc.flood = true;
        pc.egress = floodTargets(vid);
        decision = `${isBroadcast(pc.dmac) ? "Broadcast" : "Multicast"} → flooded to every other VLAN ${vid} member (${pc.egress.map((e) => e.port).join(", ") || "none"}).`;
      } else {
        const e = hw("HW_FDB", `${vid}|${pc.dmac}`);
        if (e) {
          if (e.port === pc.logicalIn) {
            pc.drop = { stage: "a_l2", reason: `destination ${pc.dmac} is on the ingress port ${pc.logicalIn} — same-port filter` };
            return;
          }
          const eg = egressTo(e.port, vid);
          if (!eg) {
            if (!pc.drop) pc.drop = { stage: "a_l2", reason: `destination port ${e.port} has no active link` };
            return;
          }
          pc.egress = [eg];
          decision = `Known unicast: FDB hit ${pc.dmac} → ${e.port}.`;
        } else {
          pc.flood = true;
          pc.egress = floodTargets(vid);
          decision = `Unknown unicast (FDB miss / DLF) → flooded to ${pc.egress.map((x) => x.port).join(", ") || "no other member"}.`;
        }
      }
      rec.step({ kind: "data", title: "L2 lookup: learn source, look up destination", detail: `${learnTxt}${decision}`, nodes: ["asic"], asic: ["a_l2"] });
    },
    l3: () => {
      if (pc.drop || !pc.l3 || pc.cpu?.action === "trap") return;
      const dst = spec.dstIp;
      const ownIps = routerIps();
      if (ownIps.includes(dst)) {
        const t = doTrap(pc.ctrl === "bgp" ? (isV6(dst) ? "bgpv6" : "bgp") : "ip2me", `destined to the switch itself (${dst})`, "a_l3");
        rec.step({ kind: pc.drop ? "error" : "cpu", title: `ip2me: ${dst} is a local address → trap to CPU`, detail: `The /32 host route for the switch's own IP points at the CPU port (queue ${t.queue}).`, nodes: ["asic"], asic: ["a_l3"] });
        return;
      }
      if (pc.ttl <= 1) {
        doTrap("ttl_error", "TTL would expire", "a_l3");
        rec.step({ kind: "cpu", title: "TTL ≤ 1 → trap to CPU", detail: "Routers must not forward a packet whose TTL would hit 0; the kernel generates ICMP Time Exceeded.", nodes: ["asic"], asic: ["a_l3"] });
        return;
      }
      const r = lpm(dst);
      if (!r) {
        pc.drop = { stage: "a_l3", reason: `LPM miss: no route to ${dst} in the hardware route table` };
        return;
      }
      const route = hw("HW_ROUTE", r)!;
      if (route.action === "DROP") {
        pc.drop = { stage: "a_l3", reason: `route ${r} is programmed with action DROP` };
        return;
      }
      let nhIp = dst;
      let rif = route.via.slice(4);
      if (route.via.startsWith("nh:")) {
        const nh = hw("HW_NEIGH", `nh|${route.via.slice(3)}`);
        nhIp = nh?.ip ?? dst;
        rif = nh?.rif ?? "";
      }
      const n = hw("HW_NEIGH", nhIp);
      if (!n) {
        pc.neighTarget = { ip: nhIp, rif };
        pc.cpu = { action: "trap", trap: "glean", queue: "0", why: `next hop ${nhIp} not resolved` };
        rec.step({ kind: "cpu", title: `LPM ${r} → next hop ${nhIp}: neighbour MISS → punt to CPU`, detail: "No host entry (MAC) for the next hop in hardware. The ASIC punts the packet so the kernel can ARP/ND for it.", nodes: ["asic"], asic: ["a_l3"] });
        return;
      }
      const rr = hw("HW_RIF", n.rif);
      const newTtl = pc.ttl - 1;
      const rewrite = `L3 rewrite: DMAC ${pc.dmac} → ${n.mac}, SMAC → ${st.routerMac}, TTL ${pc.ttl} → ${newTtl}${isV6(dst) ? "" : ", IPv4 checksum updated"}. `;
      pc.rw = { dstMac: n.mac, srcMac: st.routerMac, ttl: newTtl };
      if (rr?.type === "vlan") {
        const vid = Number(rr.vid);
        const fe = hw("HW_FDB", `${vid}|${n.mac}`);
        if (fe) {
          const eg = egressTo(fe.port, vid, rewrite);
          if (eg) pc.egress = [eg];
        } else {
          pc.flood = true;
          pc.egress = floodTargets(vid).map((e) => ({ ...e, rewrite: rewrite + e.rewrite }));
        }
      } else if (rr) {
        const eg = resolveMember(rr.port);
        if (eg) pc.egress = [{ port: eg, tagged: false, rewrite: rewrite + "sent untagged (routed port)", frame: { vlan: undefined } }];
      }
      if (!pc.egress.length && !pc.drop) pc.drop = { stage: "a_l3", reason: `egress for ${n.rif} has no active port` };
      rec.step({ kind: "data", title: `L3: LPM ${r} → next hop ${nhIp === dst ? "(directly connected)" : nhIp} via ${n.rif}`, detail: `Host table hit: ${nhIp} is at ${n.mac}. ${rewrite}`, nodes: ["asic"], asic: ["a_l3"] });
    },
    acl: () => {
      if (pc.drop || pc.cpu?.action === "trap") return;
      const own = routerIps();
      let trapTxt = "";
      const type =
        pc.ctrl === "lldp"
          ? "lldp"
          : pc.ctrl === "arp-req"
            ? "arp_request"
            : pc.ctrl === "arp-reply"
              ? "arp_response"
              : pc.ctrl === "nd"
                ? "ipv6_neighbor_discovery"
                : pc.ctrl === "ospf"
                  ? "ospf"
                  : pc.ctrl === "bgp" && own.includes(spec.dstIp)
                    ? isV6(spec.dstIp)
                      ? "bgpv6"
                      : "bgp"
                    : undefined;
      if (type) {
        const t = doTrap(type, `CoPP trap ${type}`, "a_acl");
        trapTxt = pc.drop
          ? `Trap ${type} NOT installed in hardware → ${t.action === "trap" ? "packet dropped" : "no CPU copy"}. `
          : t.installed
            ? `CoPP: ${type} → ${t.action.toUpperCase()} to CPU queue ${t.queue}. `
            : `Trap ${type} NOT installed → the CPU gets no copy. `;
      }
      // user ACL (IFP / IPCL)
      const tbl = (pc.logicalIn.startsWith("PortChannel") ? hw("HW_LAG", pc.logicalIn) : hw("HW_PORT", spec.inPort))?.acl_in;
      let aclTxt = "No user ACL bound to this port.";
      if (tbl && tbl !== "oid:0x0" && !spec.protocol.startsWith("arp") && spec.protocol !== "lldp" && spec.protocol !== "l2") {
        const entries = keysOf(st, "HW_ACL")
          .map((k) => ({ k, r: hw("HW_ACL", k)! }))
          .filter((e) => e.r.kind === "entry" && e.r.table === tbl)
          .sort((a, b) => Number(b.r.prio) - Number(a.r.prio));
        const proto = spec.protocol === "tcp" || spec.protocol === "bgp" ? "6" : spec.protocol === "udp" || spec.protocol === "vxlan" ? "17" : spec.protocol === "icmp" ? "1" : spec.protocol === "ospf" ? "89" : "";
        const dport = spec.protocol === "bgp" ? "179" : spec.protocol === "vxlan" ? "4789" : String(spec.l4Dst);
        const hit = entries.find(({ r }) => (r.src === "any" || inPrefix(spec.srcIp, r.src)) && (r.dst === "any" || inPrefix(spec.dstIp, r.dst)) && (r.proto === "any" || r.proto === proto) && (r.l4dst === "any" || r.l4dst === dport));
        if (hit) {
          const label = hit.r.rule || hit.k;
          st.counters.acl[label] = (st.counters.acl[label] ?? 0) + N;
          setRow(st, "HW_ACL", hit.k, { hits: String(Number(hit.r.hits) + N) });
          aclTxt = `TCAM match: ${label} (priority ${hit.r.prio}) → ${hit.r.action}.`;
          if (hit.r.action === "DROP") {
            pc.drop = { stage: "a_acl", reason: `denied by ACL rule ${label}` };
            pc.cpu = undefined;
          }
        } else aclTxt = "No TCAM entry matched (no rule) → permitted.";
      }
      rec.step({ kind: pc.cpu ? "cpu" : "data", title: `${v.stageLabels.a_acl}`, detail: `${trapTxt}${aclTxt}`, nodes: ["asic"], asic: ["a_acl"] });
    },
    qos: () => {
      if (pc.drop || pc.cpu?.action === "trap") return;
      pc.tc = DSCP_TC[spec.dscp] ?? 0;
      rec.step({ kind: "data", title: `QoS: DSCP ${spec.dscp} → TC ${pc.tc} → queue ${pc.tc}`, detail: "DSCP_TO_TC_MAP and TC_TO_QUEUE_MAP (CONFIG_DB QoS maps) choose the egress queue.", nodes: ["asic"], asic: ["a_qos"] });
    },
  };

  for (const s of v.ingressOrder) {
    if (pc.drop || pc.cpu?.action === "trap") break;
    stages[s]();
  }

  /* ---------------------------------------------------- sFlow (ingress) */
  let sampled = 0;
  const samplerOidRow = hw("HW_PORT", spec.inPort)?.sampler;
  const sampler = samplerOidRow && samplerOidRow !== "oid:0x0" ? hw("HW_SAMPLER", samplerOidRow) : undefined;
  if (sampler || (faults.has("sflow_failure") && getRow(st, "APPL_DB", `SFLOW_SESSION_TABLE:${spec.inPort}`))) {
    const rate = Number(sampler?.rate ?? getRow(st, "APPL_DB", `SFLOW_SESSION_TABLE:${spec.inPort}`)?.sample_rate ?? 0);
    const seq = st.counters.sampleSeq[spec.inPort] ?? 0;
    const n = rate > 0 ? Math.floor((seq + N) / rate) - Math.floor(seq / rate) : 0;
    st.counters.sampleSeq[spec.inPort] = seq + N;
    if (faults.has("sflow_failure")) {
      rec.step({ kind: "error", fault: "sflow_failure", title: "sFlow sampler not attached in hardware — 0 samples", detail: `sFlow is configured 1-in-${rate} on ${spec.inPort}, but the ASIC sampler is not bound to the port, so ${n} expected sample(s) were never copied to the CPU.`, nodes: ["asic"], asic: ["a_sflow"] });
    } else {
      sampled = n;
      rec.step({ kind: n ? "cpu" : "data", title: `sFlow sampler 1-in-${rate}: ${n} sample${n === 1 ? "" : "s"}`, detail: n ? "Sampled copies (truncated headers + metadata) go to CPU queue 2 via psample — the original keeps being forwarded in hardware." : `Packet counter ${seq} → ${seq + N}; no sample boundary crossed.`, nodes: ["asic"], asic: ["a_sflow"] }, () => {
        if (!n) return;
        st.counters.sflowSamples += n;
        const q = (st.counters.cpu["q2 samplepacket"] ??= { pkts: 0, drops: 0 });
        q.pkts += n;
      });
    }
  }

  /* ------------------------------------------------------------ drop */
  if (pc.drop) {
    rec.step(
      { kind: "error", fault: pc.drop.fault, title: `DROPPED: ${pc.drop.reason}`, detail: `The ASIC discarded ${N > 1 ? `${N.toLocaleString()} packets` : "the packet"} in hardware. Only counters record it — the CPU and tcpdump never see it. Check \`show interface counters\` (RX_DRP).`, nodes: ["asic"], asic: [pc.drop.stage] },
      () => (pcnt().rxDrops += N),
    );
    if (pc.learned) fdbLearnFlow(ctx, pc.learned.vid, pc.learned.mac, pc.learned.port, pc.learned.wrong);
    exportSamples(ctx, sampled);
    pollCounters(ctx);
    return { decision: "dropped", egress: [], drops: N, dropReason: pc.drop.reason, sampled, summary };
  }

  /* --------------------------------------------------------- forward */
  let drops = 0;
  const outPorts: string[] = [];
  if (pc.egress.length && pc.cpu?.action !== "trap") {
    const inSpeed = Number(hw("HW_PORT", spec.inPort)?.speed ?? 100000) / 1000;
    const rate = Math.min(spec.rateGbps, inSpeed);
    const notes: string[] = [];
    const served: Record<string, number> = {};
    for (const e of pc.egress) {
      const speed = Number(hw("HW_PORT", e.port)?.speed ?? 100000) / 1000;
      const win = (st.qosWindow[e.port] ??= {});
      const q = pc.tc;
      // strict queues (5-7) above q always win; DWRR queues (0-4) share what is left
      const higher = Object.entries(win).filter(([k]) => Number(k) >= 5 && Number(k) > q).reduce((a, [, x]) => a + x, 0);
      const peers = q < 5 ? Object.entries(win).filter(([k, x]) => Number(k) < 5 && Number(k) !== q && x > 0).length : 0;
      const avail = Math.max(0, speed - higher) / (peers + 1);
      const ok = Math.min(rate, avail);
      win[q] = (win[q] ?? 0) + ok;
      const frac = rate > 0 ? ok / rate : 1;
      const d = Math.round(N * (1 - frac));
      served[e.port] = N - d;
      drops += d;
      if (d) notes.push(`${e.port} queue ${q}: offered ${rate} Gb/s, ${avail.toFixed(1)} Gb/s available after higher-priority traffic (${speed} Gb/s port) → ${d.toLocaleString()} tail-dropped`);
    }
    rec.step({
      kind: drops ? "error" : "data",
      title: drops ? `MMU: congestion — ${drops.toLocaleString()} packets tail-dropped` : `MMU: buffered and admitted to queue ${pc.tc}`,
      detail: `${pc.flood ? `Replicated to ${pc.egress.length} egress port(s). ` : ""}The packet waits in the shared buffer; admission control checks per-queue thresholds. ${notes.join("; ") || "No congestion."}`,
      nodes: ["asic"],
      asic: ["a_mmu", "a_tm"],
    });
    rec.step({ kind: "data", title: `Egress queue ${pc.tc} → scheduler`, detail: "Queues 5–7 are strict priority; 0–4 share the remaining bandwidth by DWRR (illustrative profile).", nodes: ["asic"], asic: ["a_queues", "a_sched"] });
    const first = pc.egress[0];
    rec.step(
      {
        kind: "data",
        title: `Egress ${pc.egress.map((e) => e.port).join(", ")}`,
        detail: pc.egress.map((e) => `${e.port}: ${e.rewrite}`).join(" · ") + ". Egress MAC adds FCS; SerDes serialises onto the wire.",
        nodes: ["asic", "macpcs", "serdes", "phy", `port:${first.port}`],
        extra: pc.egress.map((e) => `port:${e.port}`),
        asic: ["a_rewrite", "a_eg_mac", "a_eg_serdes"],
      },
      () => {
        for (const e of pc.egress) {
          const c = (st.counters.ports[e.port] ??= { rxPkts: 0, txPkts: 0, rxBytes: 0, txBytes: 0, rxDrops: 0, txDrops: 0 });
          c.txPkts += served[e.port];
          c.txBytes += served[e.port] * spec.size;
          c.txDrops += N - served[e.port];
          const q = (st.counters.queues[`${e.port}|${pc.tc}`] ??= { pkts: 0, drops: 0 });
          q.pkts += served[e.port];
          q.drops += N - served[e.port];
          outPorts.push(e.port);
          if (served[e.port] > 0) {
            const inner: Partial<FrameInfo> = pc.fromVtep ? { srcMac: pc.smac, dstMac: pc.dmac, vxlan: undefined, info: "ICMP echo request (decapsulated inner frame)" } : {};
            const f: FrameInfo = { ...frameOf(spec), ...inner, ...pc.rw, ...e.frame };
            observe(st, "egress", "tx", e.port, f, served[e.port]);
            mirrorCopy(st, e.port, "tx", f, served[e.port]);
          }
        }
      },
    );
    if (!pc.cpu)
      rec.step({
        kind: "data",
        title: "Forwarded entirely in hardware",
        detail: `This packet never crossed PCIe: the CPU, the kernel and every SONiC container are unaware of it. \`tcpdump -i ${first.port}\` on the switch would show nothing — netdevs only see CPU-bound (trapped/copied) or CPU-originated traffic. Use port mirroring (SPAN/ERSPAN) or sFlow to observe it.`,
        nodes: [`port:${first.port}`],
      });
  } else if (!pc.cpu) {
    rec.step({ kind: "data", title: "No egress port", detail: "The VLAN has no other active member — the frame is consumed.", nodes: ["asic"], asic: ["a_l2"] });
  }

  if (pc.learned) fdbLearnFlow(ctx, pc.learned.vid, pc.learned.mac, pc.learned.port, pc.learned.wrong);
  let cpuTxt: string | undefined;
  if (pc.cpu) cpuTxt = deliverToCpu(ctx, spec, pc, N);
  exportSamples(ctx, sampled);
  pollCounters(ctx);

  const copied = !!pc.cpu && pc.cpu.action === "copy";
  const decision: PacketResult["decision"] = pc.cpu?.action === "trap" ? "trapped" : pc.flood ? (copied ? "flooded+copied" : "flooded") : outPorts.length ? (copied ? "forwarded+copied" : "forwarded") : "dropped";
  return { decision, egress: [...new Set(outPorts)], drops, cpu: cpuTxt, sampled, summary };
}

/* =============================================================== CPU side */

function cpuTx(ctx: Ctx, app: string, ports: string[], summary: string, frame: FrameInfo): void {
  const { st } = ctx;
  const live = ports.filter((p) => getRow(st, "HW_PORT", p)?.oper === "up");
  if (!live.length) return;
  ctx.rec.step(
    {
      kind: "cpu",
      title: `CPU transmits: ${summary}`,
      detail: `${app} → kernel netdev → ${ctx.v.cpuPath} → ASIC CPU port. CPU-injected packets bypass the ingress pipeline and go straight to the egress queue of ${live.join(", ")}. (tcpdump on the netdev sees these.)`,
      nodes: [app, "netdev", "drivers", "pcie", "asic", "macpcs", "serdes", "phy", `port:${live[0]}`],
      extra: live.map((p) => `port:${p}`),
      asic: ["a_cpu", "a_queues", "a_sched", "a_rewrite", "a_eg_mac", "a_eg_serdes"],
    },
    () => {
      for (const p of live) {
        st.counters.ports[p].txPkts += 1;
        st.counters.ports[p].txBytes += frame.len;
        observe(st, "cpu", "tx", p, frame);
        observe(st, "egress", "tx", p, frame);
        mirrorCopy(st, p, "tx", frame, 1);
      }
    },
  );
}

/** Ports the kernel bridge would send a broadcast to for an interface. */
function bridgePorts(ctx: Ctx, ifn: string): string[] {
  if (!ifn.startsWith("Vlan")) return [ifn];
  const vid = ifn.slice(4);
  const out: string[] = [];
  for (const k of keysOf(ctx.st, "KERNEL", "bridge|")) {
    const [, p, v] = k.split("|");
    if (v !== vid) continue;
    if (p.startsWith("PortChannel")) {
      const m = keysOf(ctx.st, "HW_LAG", `${p}|`).map((x) => x.split("|")[1]).find((x) => getRow(ctx.st, "HW_PORT", x)?.oper === "up");
      if (m) out.push(m);
    } else out.push(p);
  }
  return out;
}

function deliverToCpu(ctx: Ctx, spec: PacketSpec, pc: PC, N: number): string {
  const { st, rec } = ctx;
  const cpu = pc.cpu!;
  const qname = `q${cpu.queue} ${cpu.trap}`;
  const ifn = pc.vid !== undefined ? `Vlan${pc.vid}` : spec.inPort;
  const app =
    cpu.trap === "lldp" ? "lldpd" : cpu.trap.startsWith("bgp") ? "bgpd" : cpu.trap === "ospf" ? "ospfd" : "netdev";
  rec.step(
    {
      kind: "cpu",
      title: `${cpu.action === "copy" ? "Copy" : "Trap"} to CPU (queue ${cpu.queue}, ${cpu.trap})`,
      detail: `${cpu.why}. The CoPP policer rate-limits the CPU queue, then the packet is DMA'd over PCIe (${ctx.v.cpuPath}) and appears on the kernel netdev ${spec.inPort} — this is the only kind of traffic tcpdump on the switch can capture.`,
      nodes: ["asic", "pcie", "cpu", "drivers", "netdev", app],
      asic: ["a_cpu"],
    },
    () => {
      const q = (st.counters.cpu[qname] ??= { pkts: 0, drops: 0 });
      q.pkts += N;
      observe(st, "cpu", "rx", spec.inPort, frameOf(spec), N, pc.vid);
    },
  );
  const ownOn = (ip: string) => localAddrs(st).find((a) => a.ip === ip && (a.ifn === ifn || pc.vid === undefined));
  switch (cpu.trap) {
    case "lldp": {
      rec.step({ kind: "db", title: "lldpd parses the LLDPDU → lldp_syncd → APPL_DB", detail: "Chassis ID, port ID, system name and TTL are stored per local port; `show lldp table` reads them.", nodes: ["netdev", "lldpd", "appl_db"] }, () =>
        setRow(st, "APPL_DB", `LLDP_ENTRY_TABLE:${spec.inPort}`, { lldp_rem_chassis_id: pc.smac, lldp_rem_port_id: "Ethernet" + (spec.vlan || 0), lldp_rem_sys_name: `neighbor-${pc.smac.slice(-5).replace(":", "")}`, lldp_rem_ttl: "120" }),
      );
      return "lldpd learned a neighbour";
    }
    case "arp_request":
    case "ipv6_neighbor_discovery": {
      const own = ownOn(spec.dstIp);
      if (!own) {
        rec.step({ kind: "cpu", title: "Kernel: target is not a local address — ignored", detail: `The copy reached the kernel but ${spec.dstIp} is not configured on ${ifn}. (The hardware already flooded the original in the VLAN.)`, nodes: ["netdev"] });
        return "copied to CPU, ignored by kernel";
      }
      neighLearnFlow(ctx, own.ifn, spec.srcIp, pc.smac);
      const v6 = cpu.trap !== "arp_request";
      cpuTx(ctx, "netdev", [spec.inPort], v6 ? `ICMPv6 NA ${spec.dstIp} is-at ${st.routerMac}` : `ARP reply ${spec.dstIp} is-at ${st.routerMac}`, {
        srcMac: st.routerMac,
        dstMac: pc.smac,
        vlan: spec.tagged ? spec.vlan : undefined,
        ethertype: v6 ? "IPv6" : "ARP",
        srcIp: spec.dstIp,
        dstIp: spec.srcIp,
        proto: v6 ? "icmp6" : undefined,
        ttl: v6 ? 255 : undefined,
        len: v6 ? 86 : 60,
        info: v6 ? `ICMP6, neighbor advertisement, tgt is ${spec.dstIp}, length 32` : `ARP, Reply ${spec.dstIp} is-at ${st.routerMac}, length 46`,
      });
      return `kernel answered and learned ${spec.srcIp}`;
    }
    case "arp_response": {
      const match = localAddrs(st).find((a) => inPrefix(spec.srcIp, networkOf(a.prefix)));
      if (!match) {
        rec.step({ kind: "cpu", title: "Kernel: ARP reply for an unknown subnet — ignored", detail: "", nodes: ["netdev"] });
        return "ignored";
      }
      neighLearnFlow(ctx, match.ifn, spec.srcIp, pc.smac);
      return `kernel learned ${spec.srcIp} → ${pc.smac}`;
    }
    case "bgp":
    case "bgpv6": {
      const nb = getRow(st, "DAEMON", `bgp|neighbor|${spec.srcIp}`);
      if (!nb || !getRow(st, "DAEMON", "bgp|global")) {
        rec.step({ kind: "error", title: `bgpd: ${spec.srcIp} is not a configured neighbour — connection refused`, detail: "The TCP segment reached the CPU, but there is no `neighbor` statement for this peer, so bgpd resets the connection. Configure `router bgp` + `neighbor … remote-as …`.", nodes: ["netdev", "bgpd"] });
        return "bgpd rejected unknown peer";
      }
      rec.step({ kind: "control", title: `bgpd: session with ${spec.srcIp} Established; UPDATE ${spec.bgpPrefix}`, detail: "OPEN/KEEPALIVE exchanged (abridged), then the UPDATE's NLRI goes through best-path selection.", nodes: ["netdev", "bgpd"] }, () =>
        setRow(st, "DAEMON", `bgp|neighbor|${spec.srcIp}`, { state: "Established", pfx_rcvd: String(Number(nb.pfx_rcvd ?? 0) + 1) }),
      );
      frrRoute(ctx, spec.bgpPrefix, spec.srcIp, "bgp", "bgpd");
      return `bgpd learned ${spec.bgpPrefix}`;
    }
    case "ospf": {
      const net = keysOf(st, "DAEMON", "ospf|network|").find((k) => inPrefix(spec.srcIp, k.split("|")[2]));
      if (!net) {
        rec.step({ kind: "cpu", title: "ospfd: hello on an interface without OSPF — ignored", detail: "No `network … area …` covers this subnet.", nodes: ["netdev", "ospfd"] });
        return "ospfd ignored hello";
      }
      rec.step({ kind: "control", title: `ospfd: neighbour ${spec.srcIp} → Init`, detail: "Hello received; the state becomes 2-Way once the neighbour lists our router-id in its own hello, then DBD/LSA exchange and SPF follow.", nodes: ["netdev", "ospfd"] }, () =>
        setRow(st, "DAEMON", `ospf|neighbor|${spec.srcIp}`, { state: "Init", area: getRow(st, "DAEMON", net)!.area }),
      );
      const own = localAddrs(st).find((a) => inPrefix(spec.srcIp, networkOf(a.prefix)));
      cpuTx(ctx, "ospfd", [spec.inPort], "OSPF Hello (CPU-originated) to 224.0.0.5", { srcMac: st.routerMac, dstMac: "01:00:5e:00:00:05", ethertype: "IPv4", srcIp: own?.ip ?? "0.0.0.0", dstIp: "224.0.0.5", ttl: 1, dscp: 48, proto: "ospf", len: 82, info: "OSPFv2, Hello, length 48" });
      return "ospfd neighbour Init";
    }
    case "ip2me": {
      const icmp = spec.protocol === "icmp" || spec.protocol === "icmpv6";
      cpuTx(ctx, "netdev", [spec.inPort], icmp ? `ICMP echo reply ${spec.dstIp} → ${spec.srcIp}` : `TCP RST / ICMP port-unreachable to ${spec.srcIp}`, {
        srcMac: st.routerMac,
        dstMac: pc.smac,
        vlan: spec.tagged ? spec.vlan : undefined,
        ethertype: isV6(spec.srcIp) ? "IPv6" : "IPv4",
        srcIp: spec.dstIp,
        dstIp: spec.srcIp,
        ttl: 64,
        proto: icmp ? "icmp" : "tcp",
        l4Dst: icmp ? undefined : SPORT,
        len: icmp ? spec.size : 54,
        info: icmp ? `ICMP echo reply, id 1, seq 1, length ${spec.size - 34}` : "Flags [R.], seq 0, ack 1001, win 0, length 0",
      });
      return icmp ? "kernel replied to ping" : "kernel: no listener";
    }
    case "ttl_error":
      const gw = localAddrs(st).find((a) => inPrefix(spec.srcIp, networkOf(a.prefix)));
      cpuTx(ctx, "netdev", [spec.inPort], `ICMP Time Exceeded → ${spec.srcIp}`, { srcMac: st.routerMac, dstMac: pc.smac, vlan: spec.tagged ? spec.vlan : undefined, ethertype: "IPv4", srcIp: gw?.ip ?? "0.0.0.0", dstIp: spec.srcIp, ttl: 64, proto: "icmp", len: 70, info: `ICMP time exceeded in-transit, length 36` });
      return "kernel sent ICMP Time Exceeded";
    case "glean": {
      const t = pc.neighTarget!;
      const ports = bridgePorts(ctx, t.rif);
      rec.step({ kind: "cpu", title: `Kernel: neighbour ${t.ip} INCOMPLETE — resolving`, detail: "The punted packet is queued in the kernel while it sends ARP/NS. Until the reply arrives and NeighOrch programs the host entry, every such packet is punted (CoPP protects the CPU).", nodes: ["netdev"] }, () =>
        setRow(st, "KERNEL", `neigh|${t.ip}`, { lladdr: "", dev: t.rif, state: "INCOMPLETE" }),
      );
      const me = localAddrs(st).find((a) => a.ifn === t.rif && isV6(a.ip) === isV6(t.ip))?.ip ?? "?";
      const vtag = (p: string) => (t.rif.startsWith("Vlan") && getRow(st, "HW_VLAN", `${t.rif.slice(4)}|${p}`)?.mode === "tagged" ? Number(t.rif.slice(4)) : undefined);
      cpuTx(ctx, "netdev", ports, isV6(t.ip) ? `ICMPv6 NS who-has ${t.ip}` : `ARP who-has ${t.ip} tell ${me}`, {
        srcMac: st.routerMac,
        dstMac: isV6(t.ip) ? "33:33:ff:00:00:01" : "ff:ff:ff:ff:ff:ff",
        vlan: ports.length ? vtag(ports[0]) : undefined,
        ethertype: isV6(t.ip) ? "IPv6" : "ARP",
        srcIp: me,
        dstIp: t.ip,
        proto: isV6(t.ip) ? "icmp6" : undefined,
        len: isV6(t.ip) ? 86 : 60,
        info: isV6(t.ip) ? `ICMP6, neighbor solicitation, who has ${t.ip}, length 32` : `ARP, Request who-has ${t.ip} tell ${me}, length 46`,
      });
      return `punted: resolving ${t.ip}`;
    }
  }
  return "delivered to CPU";
}

function exportSamples(ctx: Ctx, n: number): void {
  if (!n) return;
  const { st, rec } = ctx;
  const cols = keysOf(st, "DAEMON", "hsflowd|collector|").map((k) => getRow(st, "DAEMON", k)!);
  if (!cols.length) {
    rec.step({ kind: "cpu", title: "hsflowd: no collector configured — samples discarded", detail: "Configure `sflow collector <ip>`.", nodes: ["hsflowd"] });
    return;
  }
  rec.step(
    {
      kind: "cpu",
      title: `hsflowd exports sFlow v5 → ${cols.map((c) => `${c.ip}:${c.port}`).join(", ")}`,
      detail: `${n} flow sample(s) packed into a datagram with the agent address and sampling rate, sent over UDP from the management port (eth0). The collector scales samples × rate to estimate traffic.`,
      nodes: ["hsflowd", "netdev", "drivers", "cpu", "mgmt"],
    },
    () => {
      st.counters.sflowDatagrams += cols.length;
      for (const c of cols)
        observe(st, "cpu", "tx", "eth0", { srcMac: "0c:42:a1:5e:00:00", dstMac: "00:00:5e:00:01:01", ethertype: "IPv4", srcIp: "10.250.0.10", dstIp: c.ip, ttl: 64, proto: "udp", l4Dst: Number(c.port), len: 90 + n * 128, info: `sFlowv5, IPv4 agent 10.250.0.10, agent-id 0, seqnum ${st.counters.sflowDatagrams}, uptime 0, samples ${n}, length ${48 + n * 128}` });
      setRow(st, "DAEMON", "hsflowd|stats", { samples: String(st.counters.sflowSamples), datagrams: String(st.counters.sflowDatagrams) });
    },
  );
}
