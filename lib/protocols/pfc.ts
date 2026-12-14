/**
 * Priority Flow Control on the wire (IEEE 802.1Qbb): the pause frames, the pause state they
 * leave on a switch port, and the test sender of `pfc_gen`.
 *
 * FRAME   dst 01:80:C2:00:00:01, EtherType 0x8808 (MAC control), opcode 0x0101, class-enable
 *         vector (bit n = priority n), eight 16-bit pause times in quanta of 512 bit times,
 *         padded to 60 bytes. The receiving port's MAC consumes it; it is never forwarded and
 *         never reaches the CPU.
 * STATE   every frame is counted per priority (SAI_PORT_STAT_PFC_n_RX_PKTS). On a priority
 *         with PFC enabled it stops the queue of the same number for that long: the pause
 *         record holds the part of the time the queue may not send (1 = all the time), and
 *         the total pause time (SAI_PORT_STAT_PFC_n_RX_PAUSE_DURATION_US).
 *         The bandwidth model (./qos-model.ts) stops the queue, ./pfcwd.ts watches it.
 * SENDER  a host that keeps sending pause frames, as a broken NIC does. Thousands of frames a
 *         second cannot each cross the engine: one frame a second does (capture, events),
 *         the others go through the same parser and the same counters.
 */
import { registerDaemon } from "../control/daemon";
import { transmitL2 } from "../control/packet";
import { SimContext } from "../engine/context";
import { Device, interfaceByName, isSwitch } from "../models/device";
import { featureState, peekFeatureState } from "../models/feature-state";
import { NetInterface } from "../models/interface";
import { NetworkState, getPeer } from "../models/topology";
import type { PfcState } from "../commands/sonic/qospfc";
import type { PfcCounters } from "./qos-model";

export const PFC_DMAC = "01:80:C2:00:00:01";
export const ETH_P_MAC_CONTROL = 0x8808;
const OPCODE_PFC = 0x0101;
const FRAME_BYTES = 64;
const TICK_MS = 100;

const u16 = (v: number) => [v >> 8, v & 255];

/** The bytes after the EtherType. `enable` is the class-enable bitmap. */
export function buildPfc(enable: number, quanta: number): number[] {
  const b = [...u16(OPCODE_PFC), ...u16(enable)];
  for (let p = 0; p < 8; p++) b.push(...u16(enable & (1 << p) ? quanta : 0));
  return [...b, ...Array<number>(46 - b.length).fill(0)];
}

/** Pause time per priority (undefined = class not enabled in this frame); undefined = not a PFC frame. */
export function parsePfc(b: number[] | undefined): (number | undefined)[] | undefined {
  if (!b || b.length < 20 || ((b[0] << 8) | b[1]) !== OPCODE_PFC) return undefined;
  return Array.from({ length: 8 }, (_, p) => (b[3] & (1 << p) ? (b[4 + 2 * p] << 8) | b[5 + 2 * p] : undefined));
}

// ---------------------------------------------------------------- pause state of a switch port

interface Pause {
  /** The record holds until then (ms); part of the time paused; when it was written. */
  until: number;
  frac: number;
  at: number;
  /** Total pause time, microseconds. */
  us: number;
}
/** Dropped from the copies on which paths are traced: a probe must find its way through a paused queue. */
export const PAUSE_KEY = "_pfc-pause";
type PauseStore = Record<string, Record<number, Pause>>;

export const losslessOf = (d: Device, port: string): number[] => peekFeatureState<PfcState>(d, "pfc")?.interfaces[port]?.priorities ?? [];
export const pauseOf = (d: Device, port: string, prio: number): Pause | undefined => peekFeatureState<PauseStore>(d, PAUSE_KEY)?.[port]?.[prio];

/** Part of the time a lossless queue may not send (0 = free, 1 = stopped). */
export function pausedFraction(d: Device, port: string, prio: number, now = Date.now()): number {
  const p = pauseOf(d, port, prio);
  return p && now < p.until && losslessOf(d, port).includes(prio) ? p.frac : 0;
}

/** `frac` of the last `overMs` was paused, and it goes on until a neighbour stops renewing it. */
export function pause(d: Device, port: string, prio: number, frac: number, overMs: number, now: number): void {
  const row = (featureState<PauseStore>(d, PAUSE_KEY, () => ({}))[port] ??= {});
  const p = (row[prio] ??= { until: 0, frac: 0, at: 0, us: 0 });
  const sum = Math.min(1, frac + (p.at === now ? p.frac : 0));
  p.us += Math.round((sum - (p.at === now ? p.frac : 0)) * overMs * 1000);
  p.frac = sum;
  p.at = now;
  p.until = now + overMs + TICK_MS / 2;
}

/** A port received `n` equal PFC frames, spread over `overMs`. */
function receive(d: Device, port: NetInterface, bytes: number[], n: number, overMs: number, now: number): void {
  const times = parsePfc(bytes);
  if (!times) return;
  const c = (featureState<PfcCounters>(d, "qos-pfc", () => ({}))[port.name] ??= { rx: Array(8).fill(0), tx: Array(8).fill(0) });
  times.forEach((quanta, prio) => {
    if (quanta === undefined) return;
    c.rx[prio] += n;
    const ms = (quanta * 512) / (port.speed * 1000);
    if (losslessOf(d, port.name).includes(prio)) pause(d, port.name, prio, Math.min(1, (n * ms) / overMs), overMs, now);
  });
}

registerDaemon({
  id: "pfc",
  receiveL2(ctx, d, ingress, frame) {
    if (frame.ethernet.typeCode !== ETH_P_MAC_CONTROL) return false;
    if (isSwitch(d.type) && frame.rawL3) receive(d, ingress, frame.rawL3, 1, TICK_MS, ctx.wallNow());
    return true;
  },
  describe(frame) {
    if (frame.ethernet.typeCode !== ETH_P_MAC_CONTROL) return undefined;
    const t = parsePfc(frame.rawL3);
    return t && `PFC pause, ${t.map((q, p) => (q === undefined ? "" : `priority ${p} time ${q}`)).filter(Boolean).join(", ")}, length ${frame.rawL3!.length}`;
  },
});

// ---------------------------------------------------------------- pfc_gen

export const GEN_KEY = "_pfc-gen";
export interface PfcGen {
  ports: string[];
  enable: number;
  quanta: number;
  intervalMs: number;
  left: number;
  lastMs: number;
  /** When a frame last crossed the engine. */
  wireMs?: number;
}

function peerPort(state: NetworkState, d: Device, port: NetInterface): { device: Device; port: NetInterface } | undefined {
  const peer = getPeer(state, d.id, port.id);
  const device = peer && state.devices[peer.endpoint.deviceId];
  const p = device?.interfaces.find((i) => i.id === peer!.endpoint.interfaceId);
  return device && p && peer.connection.state === "up" && device.state !== "down" && p.adminState === "up" && port.adminState === "up" ? { device, port: p } : undefined;
}

function send(ctx: SimContext, d: Device, g: PfcGen, now: number): void {
  const over = now - g.lastMs;
  const n = Math.min(g.left, Math.floor(over / g.intervalMs));
  if (!n) return;
  const bytes = buildPfc(g.enable, g.quanta);
  const wire = g.wireMs === undefined || now - g.wireMs >= 1000;
  for (const name of g.ports) {
    const port = interfaceByName(d, name);
    if (!port) continue;
    if (wire) transmitL2(ctx, d, port, PFC_DMAC, ETH_P_MAC_CONTROL, bytes, `PFC pause frame (802.1Qbb), class-enable 0x${g.enable.toString(16).padStart(2, "0")}, time ${g.quanta} quanta`);
    const peer = peerPort(ctx.state, d, port);
    const rest = wire ? n - 1 : n;
    if (!peer || !rest) continue;
    for (const [s, dir] of [[port.statistics, "tx"], [peer.port.statistics, "rx"]] as const) {
      s[`${dir}Frames`] += rest;
      s[`${dir}Bytes`] += rest * FRAME_BYTES;
      s[`${dir}Multicast`] = (s[`${dir}Multicast`] ?? 0) + rest;
    }
    if (isSwitch(peer.device.type)) receive(peer.device, peer.port, bytes, rest, over, now);
  }
  if (wire) g.wireMs = now;
  g.left -= n;
  g.lastMs = now;
}

registerDaemon({
  id: "pfc-gen",
  nextDue(d) {
    const g = peekFeatureState<PfcGen>(d, GEN_KEY);
    return g && g.lastMs + Math.max(TICK_MS, g.intervalMs);
  },
  tick(ctx, d, now) {
    const g = peekFeatureState<PfcGen>(d, GEN_KEY)!;
    send(ctx, d, g, now);
    if (!g.left) delete d.config.features![GEN_KEY];
    return true;
  },
});
