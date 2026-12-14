/**
 * PFC watchdog: syncd's polling of the lossless queues and pfcwdorch.
 *
 * sonic-swss orchagent: pfcwdorch.cpp (registration, actions, syslog, APPL_DB
 * PFC_WD_TABLE_INSTORM), pfc_detect_vs.lua and pfc_restore.lua (run once per poll, default
 * 100 ms), pfcactionhandler.cpp (counters). Per lossless queue of a port in PFC_WD:
 *   storm    for detection_time, in every poll: packets wait, none was sent and pause frames
 *            came in; or the queue is empty, nothing was sent and it was paused > 80 % of the time
 *   action   drop: the queue drops what it gets (zero buffer); forward: the queue ignores
 *            pause and sends; alert: only the log
 *   restore  no pause frame for restoration_time (alert: at once when the condition is gone)
 * BIG_RED_SWITCH stops all this and drops on every lossless queue of the switch.
 * The received-dropped counter (drops of the ingress priority group) has no source in the
 * bandwidth model and stays 0.
 */
import { registerDaemon } from "../control/daemon";
import { registerDataPlaneHook } from "../control/hooks";
import { logEvent } from "../control/syslog";
import { Device, isSwitch } from "../models/device";
import { featureState, peekFeatureState } from "../models/feature-state";
import type { Frame } from "../models/packet";
import { portOid } from "../sonicdb/asic-db";
import { queueOid } from "../sonicdb/qos-copp-db";
import type { PfcState, PfcwdState, WatchdogAction } from "../commands/sonic/qospfc";
import { losslessOf, pauseOf, pausedFraction } from "./pfc";
import { PG_KEY, PfcCounters, PgCounters, QueueCounters, classify } from "./qos-model";

export const DEFAULT_POLL_MS = 100;
/** orchagent's counter timer (COUNTER_CHECK_POLL_TIMEOUT_SEC). */
const COMMIT_MS = 1000;
const STATS = ["tx", "txDrop", "rx", "rxDrop"] as const;
type Hw = Record<(typeof STATS)[number], number>;
const ZERO: Hw = { tx: 0, txDrop: 0, rx: 0, rxDrop: 0 };

export interface PfcwdQueue {
  port: string;
  q: number;
  /** Set while the watchdog runs on the queue (ms). */
  armed?: { detection: number; restoration?: number; action: WatchdogAction };
  /** What is done to the queue now. */
  handler?: WatchdogAction;
  stormed: boolean;
  detected: number;
  restored: number;
  total: Hw;
  last: Hw;
  /** Chip counters at the last commit. */
  hw: Hw;
  /** Fields of the Lua scripts: *_last and *_LEFT. */
  pkts?: number;
  rx?: number;
  us?: number;
  detectLeft?: number;
  restoreLeft?: number;
}

export const PFCWD_KEY = "_pfcwd";
interface Runtime {
  /** The configuration the queues below were built from. */
  cfg: string;
  ports: Record<string, string>;
  bigRedSwitch: boolean;
  pollMs: number;
  commitMs: number;
  queues: Record<string, PfcwdQueue>;
}

const runtime = (d: Device) => peekFeatureState<Runtime>(d, PFCWD_KEY);
const config = (d: Device): PfcwdState => peekFeatureState<PfcState>(d, "pfc")?.pfcwd ?? {};
export const pfcwdQueues = (d: Device): PfcwdQueue[] => Object.values(runtime(d)?.queues ?? {});
/** The action now in force on a queue. */
export const pfcwdAction = (d: Device, port: string, q: number): WatchdogAction | undefined => runtime(d)?.queues[`${port}:${q}`]?.handler;

const notice = (d: Device, now: number, text: string) => logEvent(d, now, "NOTICE", "swss#orchagent", `:- ${text}`);
const hex = (oid: string) => oid.replace("oid:", "");
const where = (e: PfcwdQueue) => `on port ${e.port}, queue index ${e.q}, queue id ${hex(queueOid(e.port, e.q))} and port id ${hex(portOid(e.port))}`;

function chip(d: Device, e: PfcwdQueue): Hw {
  const c = peekFeatureState<QueueCounters>(d, "qos-queues")?.[e.port]?.[e.q];
  return { tx: c?.pkts ?? 0, txDrop: c?.dropPkts ?? 0, rx: peekFeatureState<PgCounters>(d, PG_KEY)?.[e.port]?.[e.q] ?? 0, rxDrop: 0 };
}

/** initCounters(): a storm begins. */
function begin(d: Device, e: PfcwdQueue, action: WatchdogAction): void {
  e.hw = chip(d, e);
  if (e.detected <= e.restored) {
    e.detected += 1;
    e.last = { ...ZERO };
  }
  e.stormed = true;
  e.handler = action;
}

/** commitCounters(): every second during a storm, and at its end. */
function commit(d: Device, e: PfcwdQueue, end: boolean): void {
  const hw = chip(d, e);
  for (const k of STATS) {
    e.total[k] += hw[k] - e.hw[k];
    e.last[k] += hw[k] - e.hw[k];
  }
  e.hw = hw;
  if (!end) return;
  e.restored += 1;
  e.stormed = false;
  e.handler = undefined;
}

const queue = (rt: Runtime, port: string, q: number): PfcwdQueue =>
  (rt.queues[`${port}:${q}`] ??= { port, q, stormed: false, detected: 0, restored: 0, total: { ...ZERO }, last: { ...ZERO }, hw: { ...ZERO } });

function stop(d: Device, rt: Runtime, port: string): void {
  for (const e of Object.values(rt.queues)) {
    if (e.port !== port || !e.armed) continue;
    if (e.handler && !rt.bigRedSwitch) commit(d, e, true);
    e.armed = e.pkts = e.rx = e.us = e.detectLeft = e.restoreLeft = undefined;
  }
  delete rt.ports[port];
}

const portConfig = (d: Device, port: string) => JSON.stringify([config(d).ports?.[port], losslessOf(d, port)]);
const wholeConfig = (d: Device) => JSON.stringify([config(d), peekFeatureState<PfcState>(d, "pfc")?.interfaces, d.interfaces.length]);

/** pfcwdorch doTask(): CONFIG_DB PFC_WD changed. */
function configure(d: Device, rt: Runtime, now: number): void {
  const c = config(d);
  for (const port of Object.keys(rt.ports)) {
    if (c.ports?.[port] && d.interfaces.some((i) => i.name === port)) continue;
    stop(d, rt, port);
    notice(d, now, `deleteEntry: Stopped PFC Watchdog on port ${port}`);
  }
  for (const [port, p] of Object.entries(c.ports ?? {})) {
    if (rt.ports[port] === portConfig(d, port)) continue;
    stop(d, rt, port);
    rt.ports[port] = portConfig(d, port);
    const error = (text: string) => logEvent(d, now, "ERR", "swss#orchagent", `:- createEntry: ${text}`);
    if (!p.detectionTime) {
      error("detection_time missing");
      continue;
    }
    if (!losslessOf(d, port).length) {
      notice(d, now, `registerInWdDb: No lossless TC found on port ${port}`);
      error(`Failed to start PFC Watchdog on port ${port}`);
      continue;
    }
    for (const q of losslessOf(d, port)) queue(rt, port, q).armed = { detection: p.detectionTime, restoration: p.restorationTime, action: p.action ?? "drop" };
    notice(d, now, `createEntry: Started PFC Watchdog on port ${port}`);
  }
  const brs = c.bigRedSwitch === "enable";
  if (brs !== rt.bigRedSwitch) {
    notice(d, now, `createEntry: Receive brs mode set, ${c.bigRedSwitch ?? "disable"}`);
    for (const e of Object.values(rt.queues)) {
      if (!e.handler) continue;
      commit(d, e, true);
      if (!brs) notice(d, now, `disableBigRedSwitchMode: PFC Watchdog BIG_RED_SWITCH mode disabled ${where(e)}.`);
    }
    if (brs)
      for (const i of d.interfaces)
        for (const q of i.management ? [] : losslessOf(d, i.name)) {
          const e = queue(rt, i.name, q);
          notice(d, now, `enableBigRedSwitchMode: PFC Watchdog BIG_RED_SWITCH mode enabled ${where(e)}.`);
          begin(d, e, "drop");
        }
    rt.bigRedSwitch = brs;
  }
  rt.cfg = wholeConfig(d);
}

function storm(d: Device, e: PfcwdQueue, now: number): void {
  notice(d, now, "startWdActionOnQueue: Receive notification, storm");
  if (e.handler) return;
  notice(d, now, `report_pfc_storm: PFC Watchdog detected PFC storm ${where(e)}`);
  begin(d, e, e.armed!.action);
}

function restore(d: Device, e: PfcwdQueue, now: number): void {
  notice(d, now, "startWdActionOnQueue: Receive notification, restore");
  notice(d, now, `startWdActionOnQueue: PFC Watchdog storm restored ${where(e)}.`);
  commit(d, e, true);
}

/** One poll of one queue: the two Lua scripts. Times in ms. */
function poll(d: Device, e: PfcwdQueue, pollMs: number, now: number): void {
  const { detection, restoration, action } = e.armed!;
  const c = peekFeatureState<QueueCounters>(d, "qos-queues")?.[e.port]?.[e.q];
  const pkts = c?.pkts ?? 0;
  const rx = peekFeatureState<PfcCounters>(d, "qos-pfc")?.[e.port]?.rx[e.q] ?? 0;
  const us = pauseOf(d, e.port, e.q)?.us ?? 0;
  if (!e.handler || action === "alert") {
    let found = false;
    if (e.pkts !== undefined && e.rx !== undefined && e.us !== undefined) {
      const idle = pkts === e.pkts;
      if (idle && (c?.occ ? rx > e.rx : us - e.us > pollMs * 800)) {
        const left = e.detectLeft ?? detection;
        found = left <= pollMs;
        e.detectLeft = found ? detection : left - pollMs;
      } else {
        if (e.handler) restore(d, e, now);
        e.detectLeft = detection;
      }
    }
    e.pkts = pkts;
    e.rx = found ? undefined : rx;
    e.us = found ? undefined : us;
    if (found) storm(d, e, now);
  } else if (restoration) {
    if (e.rx !== undefined) {
      const left = rx === e.rx ? (e.restoreLeft ?? restoration) : Infinity;
      if (left <= pollMs) restore(d, e, now);
      e.restoreLeft = left <= pollMs || left === Infinity ? restoration : left - pollMs;
    }
    e.rx = rx;
  }
}

/** Nothing can change in the next poll: no pause, no storm, no countdown. */
const quiet = (d: Device, e: PfcwdQueue, now: number) =>
  !e.armed || (!e.handler && now >= (pauseOf(d, e.port, e.q)?.until ?? 0) && (e.detectLeft ?? e.armed.detection) === e.armed.detection);

registerDaemon({
  id: "pfcwd",
  nextDue(d, now) {
    const rt = runtime(d);
    if (!isSwitch(d.type) || (!rt && !Object.keys(config(d).ports ?? {}).length && !config(d).bigRedSwitch)) return undefined;
    if (!rt || rt.cfg !== wholeConfig(d)) return now;
    if (rt.bigRedSwitch || Object.values(rt.queues).every((e) => quiet(d, e, now))) return undefined;
    return rt.pollMs + (config(d).pollInterval ?? DEFAULT_POLL_MS);
  },
  tick(_ctx, d, now) {
    const rt = featureState<Runtime>(d, PFCWD_KEY, () => ({ cfg: "", ports: {}, bigRedSwitch: false, pollMs: 0, commitMs: 0, queues: {} }));
    if (rt.cfg !== wholeConfig(d)) configure(d, rt, now);
    if (rt.bigRedSwitch) return true;
    const every = config(d).pollInterval ?? DEFAULT_POLL_MS;
    if (config(d).counterPoll !== "disable" && now - rt.pollMs >= every) for (const e of Object.values(rt.queues)) if (e.armed) poll(d, e, every, now);
    rt.pollMs = now;
    if (now - rt.commitMs >= COMMIT_MS) {
      for (const e of Object.values(rt.queues)) if (e.handler) commit(d, e, false);
      rt.commitMs = now;
    }
    return true;
  },
});

// ---------------------------------------------------------------- single packets (ping, …)

/** The port each packet entered a switch on: the DSCP map of that port picks the queue. */
const ingressOf = new Map<string, string>();

/** The queue of an IPv4 packet that the switch forwards (undefined: its own packet, or not IPv4). */
function queueOf(d: Device, port: string, f: Frame): number | undefined {
  const from = f.ipv4 && ingressOf.get(`${d.id}|${f.meta.packetId}`);
  return from ? classify(d, from, port, f.ipv4!.dscp ?? 0).queue : undefined;
}

registerDataPlaneHook({
  id: "a queue paused by PFC",
  portIngress(_ctx, d, iface, f) {
    if (ingressOf.size > 1000) ingressOf.clear();
    if (f.ipv4 && isSwitch(d.type)) ingressOf.set(`${d.id}|${f.meta.packetId}`, iface.name);
    return true;
  },
  portEgress(_ctx, d, iface, f) {
    const q = queueOf(d, iface.name, f);
    const action = q === undefined ? undefined : pfcwdAction(d, iface.name, q);
    return q === undefined || action === "drop" || action === "forward" || pausedFraction(d, iface.name, q) < 1;
  },
});
registerDataPlaneHook({
  id: "the PFC watchdog (queue in storm, action drop)",
  portEgress(_ctx, d, iface, f) {
    const q = queueOf(d, iface.name, f);
    return q === undefined || pfcwdAction(d, iface.name, q) !== "drop";
  },
});
