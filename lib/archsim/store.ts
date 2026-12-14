"use client";
/**
 * Browser state for one session. There is no simulation in the browser: this
 * store mirrors the server's switch from the ordered event stream, keeps a
 * snapshot per received step (for the step player), and sends user actions to
 * the server. Every tab on the same session ID converges to the same state.
 */
import { create } from "zustand";
import { SessionConnection, ConnStatus } from "./client";
import { LocalConnection, backendMode } from "./local";
import type { PacketResult } from "./packet";
import type { CaptureInfo, CaptureMode, ClientMsg, FullState, LiveState, SessionEvent, SessionMeta, StreamInfo, TermLine, TrafficBatch, WireStep } from "./protocol";
import { defaultPacket } from "./scenarios";
import type { Counters, DbDiff, Dbs, FaultId, FlowKind, PacketSpec, Snapshot, ViewMode } from "./types";
import { VENDORS, VendorProfile } from "./vendors";

export type { TermLine };

export type ClientStep = WireStep & { seq: number; snapshot?: Snapshot };

const STEP_MS = 1150;
const MAX_LOG = 3000;
const MAX_EVENTS = 3000;

function applyDiffs(s: Snapshot, diffs: DbDiff[], counters?: Counters): Snapshot {
  if (!diffs.length && !counters) return s;
  const dbs = { ...s.dbs } as Dbs;
  const copied = new Set<string>();
  for (const d of diffs) {
    if (d.row === undefined) continue;
    if (!copied.has(d.db)) {
      dbs[d.db] = { ...dbs[d.db] };
      copied.add(d.db);
    }
    if (d.row === null) delete dbs[d.db][d.key];
    else dbs[d.db][d.key] = d.row;
  }
  return { dbs, counters: counters ?? s.counters };
}

interface ArchState {
  sessionId: string | null;
  meta: SessionMeta | null;
  /** may this browser rename, keep, share and delete the session? */
  mine: boolean;
  conn: ConnStatus | "idle";
  /** "server": shared via the session server · "local": browser mode (no session server, e.g. Vercel) */
  mode: "server" | "local" | null;
  connDetail?: string;
  error?: string;
  loaded: boolean;
  vendor: VendorProfile;
  faults: FaultId[];
  prompt: string;
  live: Snapshot;
  log: ClientStep[];
  index: number;
  progress: number;
  playing: boolean;
  /** the user is deliberately inspecting the step trace (views then show that step's snapshot) */
  pinned: boolean;
  speed: number;
  term: TermLine[];
  history: string[];
  streams: Record<string, StreamInfo>;
  captures: Record<string, CaptureInfo>;
  captureLines: Record<string, string[]>;
  traffic: Record<string, { batch: TrafficBatch; kind: FlowKind; ts: number }>;
  events: SessionEvent[];
  lastPacket?: PacketResult;
  packet: PacketSpec;
  view: ViewMode;
  selected: string | null;
  scenarioId: string | null;
  kindFilter: Record<string, boolean>;

  connect(sessionId: string): void;
  disconnect(): void;
  dropConnection(): void;
  send(m: ClientMsg): void;
  runCli(line: string): void;
  interrupt(): void;
  sendPacket(spec?: Partial<PacketSpec>): void;
  setPacket(p: Partial<PacketSpec>): void;
  newTrafficWindow(): void;
  runScenario(id: string): void;
  reproduce(id: FaultId): void;
  setVendor(id: VendorProfile["id"]): void;
  toggleFault(id: FaultId): void;
  resetSwitch(): void;
  startStream(name: string, spec: PacketSpec, limit: number): void;
  startCapture(mode: CaptureMode, cmd: string): void;
  clearError(): void;

  play(): void;
  pause(): void;
  stepBy(d: number): void;
  restart(): void;
  seek(i: number): void;
  goLive(): void;
  setSpeed(s: number): void;
  tick(dtMs: number): void;
  setView(v: ViewMode): void;
  select(id: string | null): void;
  toggleKind(k: string): void;
}

let conn: SessionConnection | LocalConnection | null = null;
let leaving: ReturnType<typeof setTimeout> | undefined;

const empty: Snapshot = { dbs: {} as Dbs, counters: { ports: {}, queues: {}, cpu: {}, acl: {}, sflowSamples: 0, sflowDatagrams: 0, sampleSeq: {} } };

export const useArch = create<ArchState>((set, get) => {
  const fromLive = (st: LiveState) => ({ live: { dbs: st.dbs, counters: st.counters }, vendor: VENDORS[st.vendor], faults: st.faults, prompt: st.prompt });

  const welcome = (st: FullState) => {
    const log: ClientStep[] = st.recent.flatMap((e) => (e.type === "step" ? [{ ...e.step, seq: e.seq }] : []));
    const traffic: ArchState["traffic"] = {};
    set({
      ...fromLive(st),
      meta: st.meta,
      mine: !!st.mine,
      loaded: true,
      log,
      index: Math.max(0, log.length - 1),
      progress: 1,
      playing: false,
      term: st.term,
      history: st.history,
      streams: Object.fromEntries(st.streams.map((s) => [s.id, s])),
      captures: Object.fromEntries(st.captures.map((c) => [c.id, c])),
      captureLines: st.captureLines,
      traffic,
      events: st.recent,
    });
  };

  const event = (ev: SessionEvent) => {
    const s = get();
    const events = s.events.length >= MAX_EVENTS ? [...s.events.slice(-MAX_EVENTS + 1), ev] : [...s.events, ev];
    switch (ev.type) {
      case "step": {
        const live = applyDiffs(s.live, ev.step.diffs, ev.step.counters);
        const atEnd = !s.log.length || (s.index >= s.log.length - 1 && s.progress >= 1);
        const log = [...s.log, { ...ev.step, seq: ev.seq, snapshot: live }].slice(-MAX_LOG);
        const trimmed = s.log.length + 1 - log.length;
        const follow = atEnd && !s.playing;
        return set({ live, log, events, index: follow ? log.length - 1 : Math.max(0, s.index - trimmed), progress: follow ? 0 : s.progress, playing: follow ? true : s.playing, pinned: follow ? false : s.pinned });
      }
      case "traffic":
        return set({ live: applyDiffs(s.live, ev.diffs, ev.counters), traffic: { ...s.traffic, [ev.batch.streamId]: { batch: ev.batch, kind: ev.kind, ts: Date.now() } }, events });
      case "terminal":
        return set({ term: (ev.clear ? ev.lines : [...s.term, ...ev.lines]).slice(-1000), prompt: ev.prompt, events });
      case "capture":
        return set({
          captureLines: { ...s.captureLines, [ev.captureId]: [...(s.captureLines[ev.captureId] ?? []), ...ev.lines].slice(-500) },
          captures: s.captures[ev.captureId] ? { ...s.captures, [ev.captureId]: { ...s.captures[ev.captureId], count: ev.count } } : s.captures,
          events,
        });
      case "capture.state": {
        const captures = { ...s.captures };
        if (ev.removed) delete captures[ev.capture.id];
        else captures[ev.capture.id] = ev.capture;
        return set({ captures, events });
      }
      case "stream.state": {
        const streams = { ...s.streams };
        if (ev.removed) delete streams[ev.stream.id];
        else streams[ev.stream.id] = ev.stream;
        return set({ streams, events });
      }
      case "packet.result":
        return set({ lastPacket: ev.result, events });
      case "faults":
        return set({ faults: ev.faults, events });
      case "meta":
        return set({ meta: ev.meta, vendor: VENDORS[ev.meta.vendor], events });
      case "reset":
        return set({ ...fromLive(ev.state), log: [], index: 0, progress: 1, playing: false, traffic: {}, events, scenarioId: ev.reason.startsWith("scenario ") ? ev.reason.slice(9) : null, lastPacket: undefined });
    }
  };

  const send = (m: ClientMsg) => conn?.send(m);

  return {
    sessionId: null,
    meta: null,
    mine: false,
    conn: "idle",
    mode: null,
    loaded: false,
    vendor: VENDORS.broadcom,
    faults: [],
    prompt: "sonic#",
    live: empty,
    log: [],
    index: 0,
    progress: 1,
    playing: false,
    pinned: false,
    speed: 1,
    term: [],
    history: [],
    streams: {},
    captures: {},
    captureLines: {},
    traffic: {},
    events: [],
    packet: { ...defaultPacket },
    view: "combined",
    selected: null,
    scenarioId: null,
    kindFilter: { control: true, data: true, db: true, cpu: true, error: true },

    connect(sessionId) {
      clearTimeout(leaving);
      if (get().sessionId === sessionId && conn) return;
      conn?.close();
      conn = null;
      set({ sessionId, loaded: false, conn: "connecting", log: [], events: [], term: [], meta: null, mine: false, selected: null, error: undefined });
      const handlers = {
        welcome,
        event,
        status: (c: ConnStatus, d?: string) => set({ conn: c, connDetail: d }),
        error: (m: string) => set({ error: m }),
      };
      void backendMode().then((mode) => {
        if (get().sessionId !== sessionId || conn) return;
        set({ mode });
        conn = mode === "server" ? new SessionConnection(sessionId, handlers) : new LocalConnection(sessionId, handlers);
      });
    },
    /** Going from one view to the next takes the shell down and up again; only a real exit closes the session. */
    disconnect() {
      clearTimeout(leaving);
      leaving = setTimeout(() => {
        conn?.close();
        conn = null;
        set({ sessionId: null, conn: "idle", loaded: false });
      }, 1000);
    },
    dropConnection: () => conn?.dropConnection(),
    send,
    runCli: (line) => send({ type: "cli", line }),
    interrupt: () => send({ type: "interrupt" }),
    sendPacket(spec) {
      send({ type: "packet", spec: { ...get().packet, ...spec } });
    },
    setPacket: (p) => set({ packet: { ...get().packet, ...p } }),
    newTrafficWindow: () => send({ type: "window" }),
    runScenario: (id) => send({ type: "scenario", id }),
    reproduce: (id) => send({ type: "reproduce", id }),
    setVendor: (id) => send({ type: "vendor", id }),
    toggleFault: (id) => send({ type: "fault", id, on: !get().faults.includes(id) }),
    resetSwitch: () => send({ type: "reset" }),
    startStream: (name, spec, limit) => send({ type: "stream.start", name, spec, limit }),
    startCapture: (mode, cmd) => send({ type: "capture.start", mode, cmd }),
    clearError: () => set({ error: undefined }),

    play() {
      const { log, index, progress } = get();
      if (!log.length) return;
      if (index >= log.length - 1 && progress >= 1) set({ index: 0, progress: 0 });
      set({ playing: true, pinned: true });
    },
    pause: () => set({ playing: false }),
    stepBy(d) {
      const { log, index } = get();
      if (!log.length) return;
      set({ playing: false, pinned: true, index: Math.min(log.length - 1, Math.max(0, index + d)), progress: 1 });
    },
    restart: () => set({ index: 0, progress: 0, playing: get().log.length > 0, pinned: true }),
    seek: (i) => set({ index: Math.min(get().log.length - 1, Math.max(0, i)), progress: 1, playing: false, pinned: true }),
    goLive: () => set({ index: Math.max(0, get().log.length - 1), progress: 1, playing: false, pinned: false }),
    setSpeed: (s) => set({ speed: s }),
    tick(dt) {
      const { playing, progress, speed, index, log } = get();
      if (!playing || !log.length) return;
      let p = progress + (dt * speed) / STEP_MS;
      let i = index;
      if (p >= 1) {
        if (i < log.length - 1) {
          i += 1;
          p = 0;
        } else {
          set({ progress: 1, playing: false });
          return;
        }
      }
      set({ progress: p, index: i });
    },
    setView: (v) => set({ view: v }),
    select: (id) => set({ selected: id }),
    toggleKind: (k) => set({ kindFilter: { ...get().kindFilter, [k]: !get().kindFilter[k] } }),
  };
});

/** True while the user is inspecting a historical step (views show that step, not the live switch). */
export function useInTrace(): boolean {
  return useArch((s) => s.pinned && s.log.length > 0 && (s.playing || s.index < s.log.length - 1 || s.progress < 1));
}

/** The state every view renders: the current step's snapshot while tracing, otherwise the live switch. */
export function useSnapshot(): Snapshot {
  const inTrace = useInTrace();
  const snap = useArch((s) => s.log[s.index]?.snapshot);
  const live = useArch((s) => s.live);
  return inTrace && snap ? snap : live;
}

export const useStep = (): ClientStep | undefined => useArch((s) => (s.log.length ? s.log[s.index] : undefined));
