/**
 * The way of one packet through one switch, stage by stage, built only from what the engine
 * recorded for it (lib/trace/journey.ts). The stages are the usual order of a switching chip;
 * a vendor's own pipeline has more of them and other names.
 */
import type { SimEvent } from "../engine/events";
import { Device } from "../models/device";
import { classify } from "../protocols/qos-model";
import { classifyDrop, DropReason } from "../control/drops";
import { classifiedVlan, HeaderChange, Visit } from "./journey";

export const STAGES = {
  port: "Ingress port",
  vlan: "VLAN and STP",
  aclIn: "Ingress ACL",
  fdb: "L2: FDB",
  route: "L3: routes (LPM)",
  neighbour: "L3: neighbours",
  rewrite: "Rewrite",
  aclOut: "Egress ACL",
  queue: "Queue",
  egress: "Egress port",
  cpu: "CPU",
} as const;
export type StageId = keyof typeof STAGES;

/** used: the packet went through it and something was decided; passed: nothing to do there; stopped: dropped there; off: it never got there. */
export type StageState = "used" | "passed" | "stopped" | "off";

export interface PipelineStage {
  id: StageId;
  state: StageState;
  text: string;
  /** The recorded events this stage is drawn from. */
  events: SimEvent[];
  /** Entries of the chip's tables it matched: keys of chipTables() (lib/sonicdb/tables.ts). */
  used: string[];
}

export interface Pipeline {
  stages: PipelineStage[];
  result: "forwarded" | "flooded" | "to the CPU" | "sent by the CPU" | "dropped" | "answered by the CPU" | "consumed";
  /** SAI-style reason and the engine's own words, when it was dropped. */
  drop?: { reason: DropReason; text: string };
}

const DROP_STAGE: Partial<Record<DropReason, StageId>> = {
  INGRESS_STP_FILTER: "vlan",
  INGRESS_VLAN_FILTER: "vlan",
  VLAN_TAG_NOT_ALLOWED: "vlan",
  L2_LOOPBACK_FILTER: "fdb",
  ACL_ANY: "aclIn",
  ACL_EGRESS_PORT: "aclOut",
  LPM4_MISS: "route",
  TTL: "route",
  EXCEEDS_L3_MTU: "rewrite",
  UNRESOLVED_NEXT_HOP: "neighbour",
  L3_EGRESS_LINK_DOWN: "egress",
  EGRESS_MTU: "egress",
  EGRESS_QUEUE: "queue",
  MACSEC_EGRESS_NOT_SECURED: "egress",
  LINK_LOCAL_NOT_FORWARDED: "cpu",
  COPP_POLICER: "cpu",
  DIP_LOCAL_NO_LISTENER: "cpu",
  OTHER: "fdb",
};

const list = (xs: string[]) => [...new Set(xs)].join(", ");
const words = (e: SimEvent) => (e.message.startsWith(`${e.deviceName}: `) ? e.message.slice(e.deviceName.length + 2) : e.message);

export function pipeline(d: Device, v: Visit): Pipeline {
  const of = <K extends NonNullable<SimEvent["detail"]>["kind"]>(kind: K) => v.steps.filter((e): e is SimEvent & { detail: Extract<NonNullable<SimEvent["detail"]>, { kind: K }> } => e.detail?.kind === kind);
  const learn = of("mac-learn");
  const fdb = of("mac-lookup");
  const routes = of("route-lookup");
  const arps = of("arp-lookup");
  const traps = of("cpu-trap");
  const acl = (stage: "ingress" | "egress") => of("acl-lookup").filter((e) => e.detail.stage === stage);
  const drops = v.steps.filter((e) => e.type === "FRAME_DROPPED" || e.type === "ICMP_UNREACHABLE" || e.type === "ICMP_TIME_EXCEEDED");
  const why = drops.find((e) => classifyDrop(e.message) !== null) ?? drops[0];
  const reason = why && (classifyDrop(why.message) ?? (why.detail?.kind === "acl-lookup" && why.detail.stage === "egress" ? "ACL_EGRESS_PORT" : "ACL_ANY"));
  const dropAt = reason && (DROP_STAGE[reason] ?? "port");
  // A copy that is lost on its way out does not stop the others.
  const dropped = !!why && !v.egress.length;

  const inName = v.ingress?.interfaceName;
  const vlan = classifiedVlan(v);
  const tag = v.ingress?.frame?.vlan;
  const out = v.egress.map((e) => e.port);
  const routed = routes.length > 0;
  const changes = new Map<string, HeaderChange>(v.egress.flatMap((e) => e.changes).map((c) => [`${c.layer} ${c.field}`, c]));
  const dscp = (v.egress[0]?.event.frame ?? v.ingress?.frame)?.ipv4?.dscp ?? 0;
  const aclText = (es: ReturnType<typeof acl>) => es.map((e) => `${e.detail.table}, ${e.detail.rule}: ${e.detail.action}`).join("; ");

  const found: Partial<Record<StageId, { text: string; events?: SimEvent[] }>> = {
    port: v.ingress ? { text: `Arrived on ${inName}, ${v.ingress.frame!.meta.sizeBytes} bytes`, events: [v.ingress] } : undefined,
    vlan: v.ingress && vlan !== undefined ? { text: `VLAN ${vlan} ${tag ? "from the tag" : "of the port, the frame has no tag"}` } : undefined,
    aclIn: acl("ingress").length ? { text: aclText(acl("ingress")), events: acl("ingress") } : undefined,
    fdb:
      learn.length || fdb.length
        ? {
            text: [...learn.map((e) => `${e.detail.sourceMac} ${e.detail.moved ? "moved to" : "learned on"} ${e.detail.ingressInterface}`), ...fdb.map((e) => (e.detail.action === "forward" ? `${e.detail.destinationMac} is behind ${list(e.detail.outputInterfaces)}` : `${e.detail.result.replace("-", " ")}: flood to ${list(e.detail.outputInterfaces) || "no other port"}`))].join("; "),
            events: [...learn, ...fdb],
          }
        : undefined,
    route: routed
      ? {
          text: routes
            .map((e) => {
              const m = e.detail.routingTable.find((r) => r.matched);
              return m ? `${e.detail.destinationIp} matches ${m.destination}/${m.prefix} ${m.nextHop ? `via ${m.nextHop}` : "(connected)"} on ${m.iface}` : `no route to ${e.detail.destinationIp}`;
            })
            .join("; "),
          events: routes,
        }
      : undefined,
    neighbour: arps.length ? { text: arps.map((e) => (e.detail.result === "resolved" ? `${e.detail.targetIp} is at ${e.detail.resolvedMac}` : `${e.detail.targetIp} unknown: the CPU asks with ARP`)).join("; "), events: arps } : routed && out.length ? { text: `Already known: the next hop is at ${v.egress[0].event.frame!.ethernet.dstMac}` } : undefined,
    rewrite: changes.size ? { text: list([...changes.values()].map((c) => c.field)) + " changed" } : undefined,
    aclOut: acl("egress").length ? { text: aclText(acl("egress")), events: acl("egress") } : undefined,
    queue: out.length ? { text: list(out.map((p) => `${p} queue ${classify(d, inName, p, dscp).queue}`)) + ` (DSCP ${dscp}, QoS maps as they are now)` } : undefined,
    egress: out.length ? { text: `Sent out of ${list(out)}`, events: v.egress.map((e) => e.event) } : undefined,
    cpu: traps.length
      ? { text: traps.map((e) => `trap ${e.detail.trapId}, group ${e.detail.group}, CPU queue ${e.detail.queue}`).join("; "), events: traps }
      : !v.ingress
        ? { text: "Created by software on this switch" }
        : undefined,
  };
  const SKIPPED: Record<StageId, string> = {
    port: "Not used: the packet starts on this switch",
    vlan: routed ? "Not used: a routed port, no VLAN" : "Nothing recorded",
    aclIn: "No ACL bound here looks at this packet",
    fdb: routed ? "Not used: the packet is routed out of an L3 port" : "Not looked up",
    route: "Not used: the packet stays in its VLAN",
    neighbour: routed ? "Not looked up" : "Not used: the packet stays in its VLAN",
    rewrite: "Headers unchanged",
    aclOut: "No ACL bound here looks at this packet",
    queue: "Did not leave",
    egress: "Did not leave",
    cpu: "Not used: the packet did not go to the programs of the switch",
  };
  const aclKeys = (es: ReturnType<typeof acl>) => es.map((e) => `ACL|${e.detail.table}|${e.detail.rule}`);
  const used: Partial<Record<StageId, string[]>> = {
    vlan: vlan === undefined ? [] : [`VLAN|${vlan}`],
    aclIn: aclKeys(acl("ingress")),
    fdb: fdb.filter((e) => e.detail.result === "found").map((e) => `L2 MAC|${e.detail.vlan}|${e.detail.destinationMac}`),
    route: routes.flatMap((e) => {
      const m = e.detail.routingTable.find((r) => r.matched);
      return m ? [`L3 ROUTE|${m.destination}/${m.prefix}|${m.nextHop ?? "link"}`] : [];
    }),
    neighbour: [...arps.filter((e) => e.detail.result === "resolved").map((e) => `L3 HOST|${e.detail.targetIp}`), ...d.arpTable.filter((a) => routed && out.length && a.mac === v.egress[0].event.frame!.ethernet.dstMac).map((a) => `L3 HOST|${a.ip}`)],
    aclOut: aclKeys(acl("egress")),
  };
  const ids = Object.keys(STAGES) as StageId[];
  const stopAt = dropped ? ids.indexOf(dropAt!) : -1;
  const stages = ids.map((id, i): PipelineStage => ({ ...state(id, i), used: used[id] ?? [] }));
  function state(id: StageId, i: number): Omit<PipelineStage, "used"> {
    const f = found[id];
    const here = dropAt === id && why;
    if (here) return { id, state: dropped ? "stopped" : "used", text: [f?.text, words(why)].filter(Boolean).join("; "), events: [...(f?.events ?? []), why] };
    if (f) return { id, state: "used", text: f.text, events: f.events ?? [] };
    if (id === "cpu" || (id === "port" && !v.ingress)) return { id, state: "off", text: SKIPPED[id], events: [] };
    if (dropped && i > stopAt) return { id, state: "off", text: "Not reached", events: [] };
    // Handed to the CPU and gone no further: the rest of the chip never saw it.
    if (!out.length && ["rewrite", "aclOut", "queue", "egress"].includes(id)) return { id, state: "off", text: SKIPPED[id], events: [] };
    return { id, state: "passed", text: SKIPPED[id], events: [] };
  }
  const flooded = fdb.some((e) => e.detail.action === "flood");
  return {
    stages,
    result: dropped ? "dropped" : !v.ingress ? "sent by the CPU" : out.length ? (flooded ? "flooded" : "forwarded") : v.end ? "answered by the CPU" : traps.length ? "to the CPU" : "consumed",
    drop: why && { reason: reason!, text: words(why) },
  };
}

/** The visit of `deviceId` that a hop (a FRAME_SENT event) ends or starts in. */
export function visitOfHop(visits: readonly Visit[], events: readonly SimEvent[], hopId: string, deviceId: string): Visit | undefined {
  const out = visits.find((v) => v.deviceId === deviceId && v.egress.some((e) => e.event.id === hopId));
  if (out) return out;
  const at = events.findIndex((e) => e.id === hopId);
  return visits.find((v) => v.deviceId === deviceId && v.ingress && events.indexOf(v.ingress) > at);
}
