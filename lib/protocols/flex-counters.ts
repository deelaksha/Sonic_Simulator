/**
 * Flex counters: which chip counters COUNTERS_DB holds, and how old they are.
 *
 * The chip counts all the time (interface statistics, queue and PFC counters of the
 * device model). syncd copies a group of them to COUNTERS_DB once per POLL_INTERVAL of
 * the group, and stops when the group is disabled (sonic-swss flexcounterorch.cpp,
 * CONFIG_DB FLEX_COUNTER_TABLE). Everything a user reads - portstat, queuestat, SNMP,
 * sFlow counter samples, COUNTERS_DB - comes from that copy: countersDb().
 *
 * The copies are in features["counters"].db, taken by the counters daemon. When a poll
 * is due and the daemon has not run yet, the copy is taken as done: the live values.
 */
import { Device } from "../models/device";
import { InterfaceStats, emptyStats } from "../models/interface";
import { peekFeatureState } from "../models/feature-state";
import type { QueueCounter } from "./qos-model";

/** Ranges and defaults of sonic-utilities counterpoll/main.py and flexcounterorch, in ms. */
export const POLL_TYPES = {
  port: { min: 100, max: 30000, default: 1000, keys: ["PORT"] },
  queue: { min: 100, max: 30000, default: 10000, keys: ["QUEUE"] },
  "pg-drop": { min: 1000, max: 30000, default: 10000, keys: ["PG_DROP"] },
  "port-buffer-drop": { min: 30000, max: 300000, default: 60000, keys: ["PORT_BUFFER_DROP"] },
  rif: { min: 1000, max: 30000, default: 1000, keys: ["RIF"] },
  "flowcnt-trap": { min: 1000, max: 30000, default: 10000, keys: ["FLOW_CNT_TRAP"] },
  srv6: { min: 1000, max: 30000, default: 10000, keys: ["SRV6"] },
  // One command sets all three watermark groups.
  watermark: { min: 1000, max: 60000, default: 60000, keys: ["QUEUE_WATERMARK", "PG_WATERMARK", "BUFFER_POOL_WATERMARK"] },
};
export type PollType = keyof typeof POLL_TYPES;

export interface CounterpollState {
  types: Record<string, { enabled: boolean; intervalMs?: number }>;
}

export function pollConfig(d: Device, type: PollType): { enabled: boolean; intervalMs: number } {
  const e = peekFeatureState<CounterpollState>(d, "counterpoll")?.types[type];
  // enable_counters.py turns on every group at first boot except SRV6.
  return { enabled: e?.enabled ?? type !== "srv6", intervalMs: e?.intervalMs ?? POLL_TYPES[type].default };
}

/** A copy of one group and when it was taken. */
export type FlexDb = Partial<Record<PollType, { at: number; v: Record<string, unknown> }>>;

const feature = (d: Device, id: string) => peekFeatureState<Record<string, unknown>>(d, id) ?? {};
type Traps = { traps?: Record<string, unknown> };

/** The chip counters of a group now. Groups that are not here have no counters in the model. */
const CHIP: Partial<Record<PollType, (d: Device) => Record<string, unknown>>> = {
  port: (d) => ({
    stats: Object.fromEntries(d.interfaces.filter((i) => !i.management).map((i) => [i.name, i.statistics])),
    drops: feature(d, "drops"),
    pfc: feature(d, "qos-pfc"),
  }),
  queue: (d) => ({ port: feature(d, "qos-queues"), cpu: feature(d, "cpu-queues") }),
  rif: (d) => Object.fromEntries(d.interfaces.filter((i) => !i.management && i.ipv4.length).map((i) => [i.name, i.statistics])),
  "flowcnt-trap": (d) => ({ ...(feature(d, "copp-runtime") as Traps).traps }),
  srv6: (d) => feature(d, "srv6-rt"),
  watermark: (d) => Object.fromEntries(Object.entries(feature(d, "qos-queues") as Record<string, QueueCounter[]>).map(([p, qs]) => [p, qs.map((q) => q.wm)])),
};
const TYPES = Object.keys(CHIP) as PollType[];

const db = (d: Device) => peekFeatureState<{ db?: FlexDb }>(d, "counters")?.db ?? {};

/** The copy of one group as COUNTERS_DB has it; undefined = polling is disabled since the start. */
function read(d: Device, type: PollType, now: number): Record<string, unknown> | undefined {
  const c = pollConfig(d, type);
  const s = db(d)[type];
  return c.enabled && (!s || now - s.at >= c.intervalMs) ? CHIP[type]!(d) : s?.v;
}

/** COUNTERS_DB has no values of this group (disabled before the first poll). */
export const neverPolled = (d: Device, type: PollType) => !pollConfig(d, type).enabled && !db(d)[type];

/** Poll the groups that are due into `to`. `freeze`: the last poll of a group that is being disabled. */
export function pollFlex(d: Device, to: FlexDb, now: number, freeze?: PollType): void {
  for (const type of freeze ? [freeze] : TYPES) {
    const c = pollConfig(d, type);
    const s = to[type];
    if (CHIP[type] && c.enabled && (!s || now - s.at >= c.intervalMs)) to[type] = { at: now, v: structuredClone(CHIP[type]!(d)) };
  }
}

/** When the next poll would change something (undefined = the counters are at rest). */
export function nextPoll(d: Device, now: number): number | undefined {
  let next: number | undefined;
  for (const type of TYPES) {
    const c = pollConfig(d, type);
    if (!c.enabled) continue;
    const s = db(d)[type];
    let due = s ? s.at + c.intervalMs : now;
    if (s && due <= now) {
      if (JSON.stringify(CHIP[type]!(d)) === JSON.stringify(s.v)) continue;
      due = now;
    }
    if (next === undefined || due < next) next = due;
  }
  return next;
}

/**
 * The device as a reader of COUNTERS_DB sees it: the same object with the polled copies in
 * place of the chip counters. For reading only.
 */
export function countersDb(d: Device, now = Date.now()): Device {
  const port = read(d, "port", now) as { stats: Record<string, InterfaceStats>; drops: unknown; pfc: unknown } | undefined;
  const queue = read(d, "queue", now) as { port: Record<string, QueueCounter[]>; cpu: unknown } | undefined;
  const wm = (read(d, "watermark", now) ?? {}) as Record<string, number[]>;
  const traps = read(d, "flowcnt-trap", now);
  const features: Record<string, unknown> = { ...d.config.features, drops: port?.drops ?? {}, "qos-pfc": port?.pfc ?? {}, "cpu-queues": queue?.cpu ?? {} };
  const none = { pkts: 0, bytes: 0, dropPkts: 0, dropBytes: 0, wredDropPkts: 0, occ: 0 };
  features["qos-queues"] = Object.fromEntries(
    [...new Set([...Object.keys(queue?.port ?? {}), ...Object.keys(wm)])].map((p) => [p, Array.from({ length: 8 }, (_, q) => ({ ...none, ...queue?.port[p]?.[q], wm: wm[p]?.[q] ?? 0 }))]),
  );
  if (features["copp-runtime"]) features["copp-runtime"] = { ...(features["copp-runtime"] as Traps), traps: traps ?? {} };
  return {
    ...d,
    interfaces: d.interfaces.map((i) => (i.management ? i : { ...i, statistics: port?.stats[i.name] ?? emptyStats() })),
    config: { ...d.config, features },
  };
}

/** Counters of the SRv6 SIDs, by SID prefix (SRV6 group). */
export const srv6Stats = (d: Device, now = Date.now()) => (read(d, "srv6", now) ?? {}) as Record<string, { packets: number; bytes: number }>;

/** Counters of the routed interfaces (RIF group). */
export const rifStats = (d: Device, now = Date.now()) => (read(d, "rif", now) ?? {}) as Record<string, InterfaceStats>;
