/**
 * Wire protocol between the session server (server.ts / lib/server) and the
 * browser. One session = one simulated switch on the server; every browser tab
 * is a subscriber. All state changes reach clients as ordered SessionEvents.
 */
import type { PacketResult } from "./packet";
import type { Counters, Dbs, FaultId, FlowKind, PacketSpec, Step } from "./types";
import type { VendorProfile } from "./vendors";

export interface SessionMeta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** a temporary session is deleted after this; see `expired` */
  expiresAt: number;
  /** kept by its owner: it does not expire */
  saved?: boolean;
  /** anybody with the link may open it; otherwise only the browser that made it */
  shared?: boolean;
  vendor: VendorProfile["id"];
}

export interface TermLine {
  text: string;
  tone: "in" | "out" | "err" | "info";
}

/** A step as it travels on the wire: diffs carry the new row values, no snapshot. */
export type WireStep = Omit<Step, "snapshot"> & { ts: number };

export interface StreamInfo {
  id: string;
  name: string;
  spec: PacketSpec;
  /** packets per second (derived from rate and size unless capped) */
  pps: number;
  running: boolean;
  /** stop after this many packets (0 = continuous) */
  limit: number;
  sent: number;
  forwarded: number;
  dropped: number;
  toCpu: number;
  lastDecision?: string;
  startedAt: number;
}

export type CaptureMode = "cpu" | "ingress" | "egress" | "span";

export interface CaptureInfo {
  id: string;
  mode: CaptureMode;
  /** the tcpdump-style command line */
  cmd: string;
  iface: string;
  running: boolean;
  /** packets matched so far */
  count: number;
  startedAt: number;
  owner: "terminal" | "capture";
}

export interface TrafficBatch {
  streamId: string;
  count: number;
  decision: PacketResult["decision"];
  egress: string[];
  drops: number;
  cpu?: string;
  sampled: number;
  /** component path for the continuous-flow animation */
  nodes: string[];
  extra: string[];
  asic: string[];
}

interface EventBase {
  sessionId: string;
  seq: number;
  eventId: string;
  ts: number;
  /** component that produced the event / that it targets */
  source: string;
  destination: string;
  status: "ok" | "error" | "drop" | "info";
  traceId?: string;
  packetId?: string;
}

export type SessionEvent = EventBase &
  (
    | { type: "step"; step: WireStep }
    | { type: "traffic"; batch: TrafficBatch; kind: FlowKind; diffs: Step["diffs"]; counters?: Counters }
    | { type: "terminal"; lines: TermLine[]; prompt: string; clear?: boolean }
    | { type: "capture"; captureId: string; lines: string[]; count: number }
    | { type: "capture.state"; capture: CaptureInfo; removed?: boolean }
    | { type: "stream.state"; stream: StreamInfo; removed?: boolean }
    | { type: "packet.result"; result: PacketResult }
    | { type: "faults"; faults: FaultId[] }
    | { type: "meta"; meta: SessionMeta }
    | { type: "reset"; reason: string; state: LiveState }
  );

/** An event before the session stamps sessionId / seq / eventId / ts on it. */
export type EventBody = SessionEvent extends infer E ? (E extends unknown ? Omit<E, "sessionId" | "seq" | "eventId" | "ts"> : never) : never;

export interface LiveState {
  vendor: VendorProfile["id"];
  faults: FaultId[];
  prompt: string;
  dbs: Dbs;
  counters: Counters;
}

export interface FullState extends LiveState {
  /** may the browser that gets this rename, keep, share and delete the session? */
  mine?: boolean;
  meta: SessionMeta;
  seq: number;
  term: TermLine[];
  history: string[];
  streams: StreamInfo[];
  captures: CaptureInfo[];
  captureLines: Record<string, string[]>;
  /** recent events (newest last) — timeline, logs and step history after a refresh */
  recent: SessionEvent[];
}

export type ClientMsg =
  | { type: "cli"; line: string }
  | { type: "interrupt" }
  | { type: "packet"; spec: PacketSpec }
  | { type: "scenario"; id: string }
  | { type: "reproduce"; id: FaultId }
  | { type: "fault"; id: FaultId; on: boolean }
  | { type: "vendor"; id: VendorProfile["id"] }
  | { type: "reset" }
  | { type: "window" }
  | { type: "stream.start"; name: string; spec: PacketSpec; limit: number }
  | { type: "stream.stop"; id: string }
  | { type: "stream.resume"; id: string }
  | { type: "stream.remove"; id: string }
  | { type: "capture.start"; mode: CaptureMode; cmd: string }
  | { type: "capture.stop"; id: string }
  | { type: "capture.remove"; id: string }
  | { type: "ping" };

export type ServerMsg =
  | { type: "welcome"; state: FullState }
  | { type: "replay"; events: SessionEvent[] }
  | { type: "event"; event: SessionEvent }
  | { type: "error"; message: string }
  | { type: "gone"; reason: "expired" | "deleted" | "not-found" | "private" }
  | { type: "pong" };

/** What an owner can change about a session. */
export type SessionPatch = { name?: string; saved?: boolean; shared?: boolean };

export const expired = (m: SessionMeta, now = Date.now()) => !m.saved && m.expiresAt <= now;

export const SESSION_ID_RE = /^[a-z0-9]{10}$/;

/** packets per second for a given rate (Gb/s) and frame size (bytes) */
export const ppsFor = (rateGbps: number, size: number) => Math.max(1, Math.round((rateGbps * 1e9) / (Math.max(64, size) * 8)));
