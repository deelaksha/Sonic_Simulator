/**
 * One simulation session on the server: a single ArchSim switch plus its shared
 * terminal, traffic streams, capture sessions and an ordered event ring. Every
 * browser tab on the same session ID is just a subscriber; nothing is simulated
 * in the browser.
 */
import type { WebSocket } from "ws";
import { ArchSim, SavedSim } from "../archsim/engine";
import { describe } from "../archsim/packet";
import type { CaptureInfo, CaptureMode, ClientMsg, EventBody, FullState, LiveState, ServerMsg, SessionEvent, SessionMeta, StreamInfo, TermLine, TrafficBatch, WireStep } from "../archsim/protocol";
import { ppsFor } from "../archsim/protocol";
import { defaultPacket } from "../archsim/scenarios";
import { TcpdumpOpts, formatObs, matchObs, parseTcpdump } from "../archsim/tcpdump";
import type { DbDiff, FlowKind, ObsPoint, PacketSpec, Step } from "../archsim/types";
import { FAULT_BY_ID } from "../archsim/faults";

export interface SessionLimits {
  maxEvents: number;
  maxTerm: number;
  maxStreams: number;
  maxCaptures: number;
  maxCaptureLines: number;
  tickMs: number;
}

export const DEFAULT_LIMITS: SessionLimits = { maxEvents: 3000, maxTerm: 1000, maxStreams: 8, maxCaptures: 8, maxCaptureLines: 500, tickMs: 1000 };

export interface SnapshotRec {
  id: string;
  name: string;
  createdAt: number;
  sim: SavedSim;
}

/** On-disk / export format. */
export interface SavedSession {
  format: "sonic-sim-session";
  version: 1;
  meta: SessionMeta;
  /** hash of the owner's cookie; never leaves the server */
  owner?: string;
  seq: number;
  sim: SavedSim;
  term: TermLine[];
  history: string[];
  streams: StreamInfo[];
  captures: (CaptureInfo & { lines: string[] })[];
  snapshots: SnapshotRec[];
  recent: SessionEvent[];
}

interface CaptureRt {
  info: CaptureInfo;
  opts: TcpdumpOpts;
  points: ObsPoint[];
  lines: string[];
}


const POINTS: Record<CaptureMode, ObsPoint[]> = { cpu: ["cpu"], ingress: ["ingress"], egress: ["egress"], span: ["span"] };

export class Session {
  sim: ArchSim;
  seq = 0;
  ring: SessionEvent[] = [];
  term: TermLine[] = [];
  history: string[] = [];
  streams = new Map<string, StreamInfo>();
  captures = new Map<string, CaptureRt>();
  snapshots: SnapshotRec[] = [];
  clients = new Set<WebSocket>();
  lastActive = Date.now();
  dirty = false;
  owner?: string;
  /** when a tab was last connected */
  lastSeen = Date.now();
  onDirty?: () => void;
  private fg?: string;
  private obsSeen = 0;
  private timer?: ReturnType<typeof setInterval>;
  private lastTick?: number;
  private nid = 0;

  constructor(
    public meta: SessionMeta,
    private limits: SessionLimits = DEFAULT_LIMITS,
    saved?: SavedSession,
  ) {
    if (saved) {
      this.owner = saved.owner;
      this.sim = ArchSim.fromJSON(saved.sim, { snapshots: false });
      this.seq = saved.seq;
      this.term = saved.term;
      this.history = saved.history;
      this.snapshots = saved.snapshots ?? [];
      this.ring = saved.recent ?? [];
      for (const s of saved.streams) this.streams.set(s.id, s);
      for (const c of saved.captures) {
        const opts = parseTcpdump(c.cmd);
        if (!("error" in opts)) this.captures.set(c.id, { info: { ...c, owner: c.owner === "terminal" ? "capture" : c.owner }, opts, points: POINTS[c.mode], lines: c.lines });
      }
      this.obsSeen = this.sim.st.obsSeq;
      this.nid = this.seq;
      this.ensureTimer();
    } else {
      this.sim = new ArchSim(meta.vendor, { snapshots: false });
      this.term = [
        { text: "SIMULATED SONiC TERMINAL — commands run against the session's server-side switch model, not a real DUT.", tone: "info" },
        { text: "Every browser tab on this session shares this console. Try: configure terminal · vlan 100 · exit · interface Ethernet8 · switchport access Vlan 100 · end", tone: "info" },
      ];
    }
  }

  /* ------------------------------------------------------------- plumbing */

  private id(p: string) {
    return `${p}${++this.nid}`;
  }

  private touch() {
    this.lastActive = Date.now();
    this.meta.updatedAt = this.lastActive;
    this.dirty = true;
    this.onDirty?.();
  }

  emit(body: EventBody): SessionEvent {
    const seq = ++this.seq;
    const ev = { ...body, sessionId: this.meta.id, seq, eventId: `${this.meta.id}:${seq}`, ts: Date.now() } as SessionEvent;
    this.ring.push(ev);
    if (this.ring.length > this.limits.maxEvents) this.ring.splice(0, this.ring.length - this.limits.maxEvents);
    this.send({ type: "event", event: ev });
    this.touch();
    return ev;
  }

  send(msg: ServerMsg, only?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const c of only ? [only] : this.clients) if (c.readyState === 1) c.send(data);
  }

  liveState(clone = false): LiveState {
    const { dbs, counters } = this.sim.liveState();
    const s = { vendor: this.sim.vendor.id, faults: [...this.sim.faults], prompt: this.prompt, dbs, counters };
    return clone ? structuredClone(s) : s;
  }

  get prompt() {
    return this.fg ? "" : this.sim.prompt;
  }

  fullState(): FullState {
    return {
      ...this.liveState(),
      meta: this.meta,
      seq: this.seq,
      term: this.term,
      history: this.history,
      streams: [...this.streams.values()],
      captures: [...this.captures.values()].map((c) => c.info),
      captureLines: Object.fromEntries([...this.captures.values()].map((c) => [c.info.id, c.lines])),
      recent: this.ring.slice(-600),
    };
  }

  /** Events after `lastSeq`, or undefined if the ring no longer reaches back that far. */
  since(lastSeq: number): SessionEvent[] | undefined {
    if (lastSeq > this.seq) return undefined;
    if (lastSeq === this.seq) return [];
    const first = this.ring[0]?.seq ?? this.seq + 1;
    if (first > lastSeq + 1) return undefined;
    return this.ring.filter((e) => e.seq > lastSeq);
  }

  save(): SavedSession {
    return {
      format: "sonic-sim-session",
      version: 1,
      meta: this.meta,
      owner: this.owner,
      seq: this.seq,
      sim: this.sim.toJSON(),
      term: this.term.slice(-this.limits.maxTerm),
      history: this.history,
      streams: [...this.streams.values()],
      captures: [...this.captures.values()].map((c) => ({ ...c.info, lines: c.lines })),
      snapshots: this.snapshots,
      recent: this.ring.slice(-400),
    };
  }

  /** Running traffic keeps a session loaded even with no browser attached. */
  get busy() {
    return [...this.streams.values()].some((s) => s.running);
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const c of this.clients) c.close(4410, "session closed");
    this.clients.clear();
  }

  /* --------------------------------------------------------------- events */

  private stepEvent(s: Step): EventBody {
    const { snapshot: _snap, ...rest } = s;
    void _snap;
    const step: WireStep = { ...rest, ts: Date.now() };
    return { type: "step", step, source: s.nodes[0] ?? "", destination: s.nodes[s.nodes.length - 1] ?? "", status: s.kind === "error" ? "error" : "ok", traceId: s.traceId, packetId: s.packetId };
  }

  private emitSteps(steps: Step[]) {
    for (const s of steps) this.emit(this.stepEvent(s));
  }

  private termOut(lines: TermLine[], clear = false) {
    if (clear) this.term = [];
    this.term.push(...lines);
    if (this.term.length > this.limits.maxTerm) this.term.splice(0, this.term.length - this.limits.maxTerm);
    this.emit({ type: "terminal", lines, prompt: this.prompt, clear, source: "klish", destination: "terminal", status: lines.some((l) => l.tone === "err") ? "error" : "ok" });
  }

  /** Route new packet observations into running captures. */
  private pumpCaptures() {
    const obs = this.sim.st.observations.filter((o) => o.seq > this.obsSeen);
    this.obsSeen = this.sim.st.obsSeq;
    if (!obs.length) return;
    for (const c of this.captures.values()) {
      if (!c.info.running) continue;
      const lines: string[] = [];
      let n = 0;
      for (const o of obs) {
        if (!matchObs(o, c.opts, c.points)) continue;
        const left = c.opts.count ? c.opts.count - c.info.count - n : Infinity;
        if (left <= 0) break;
        n += Math.min(o.count, left);
        lines.push(...formatObs(o, c.opts).split("\n"));
      }
      if (!n) continue;
      c.info.count += n;
      c.lines.push(...lines);
      if (c.lines.length > this.limits.maxCaptureLines) c.lines.splice(0, c.lines.length - this.limits.maxCaptureLines);
      this.emit({ type: "capture", captureId: c.info.id, lines, count: c.info.count, source: c.info.mode === "cpu" ? "netdev" : "asic", destination: "capture", status: "ok" });
      if (c.info.owner === "terminal") this.termOut(lines.map((text) => ({ text, tone: "out" as const })));
      if (c.opts.count && c.info.count >= c.opts.count) this.stopCapture(c.info.id);
    }
  }

  /** Reset-type operations: clients restart from the state just before the first recorded step. */
  private resetOp(reason: string, fn: () => void) {
    let base: LiveState | undefined;
    this.sim.baseHook = () => (base = this.liveState(true));
    fn();
    this.sim.baseHook = undefined;
    this.obsSeen = 0;
    this.emit({ type: "reset", reason, state: base ?? this.liveState(), source: "session", destination: "all", status: "info" });
    this.emitSteps(this.sim.log);
    this.pumpCaptures();
  }

  /* ------------------------------------------------------------- commands */

  handle(msg: ClientMsg, from?: WebSocket): void {
    this.lastActive = Date.now();
    switch (msg.type) {
      case "ping":
        return this.send({ type: "pong" }, from);
      case "cli":
        return this.cli(msg.line);
      case "interrupt":
        if (this.fg) this.stopCapture(this.fg);
        else this.termOut([{ text: `${this.prompt} ^C`, tone: "in" }]);
        return;
      case "packet": {
        const r = this.sim.packet({ ...defaultPacket, ...msg.spec });
        this.emitSteps(r.steps);
        this.emit({ type: "packet.result", result: r.result, packetId: r.packetId, traceId: r.packetId, source: `port:${msg.spec.inPort}`, destination: r.result.egress[0] ? `port:${r.result.egress[0]}` : r.result.decision === "trapped" ? "cpu" : "asic", status: r.result.decision === "dropped" ? "drop" : "ok" });
        this.pumpCaptures();
        return;
      }
      case "scenario":
        this.stopAllStreams();
        return this.resetOp(`scenario ${msg.id}`, () => {
          this.sim.scenario(msg.id);
          this.termOut([{ text: `# scenario "${msg.id}": switch reset, setup applied silently, then these ran:`, tone: "info" }, ...this.transcript()]);
        });
      case "reproduce":
        if (!FAULT_BY_ID[msg.id]) return;
        this.stopAllStreams();
        return this.resetOp(`reproduce ${msg.id}`, () => {
          this.sim.reproduce(msg.id);
          this.termOut([{ text: `# fault "${msg.id}" reproduced: clean setup without the fault, then these ran WITH it:`, tone: "info" }, ...this.transcript()]);
          this.emitFaults();
        });
      case "fault":
        if (!FAULT_BY_ID[msg.id]) return;
        if (msg.on) this.sim.faults.add(msg.id);
        else this.sim.faults.delete(msg.id);
        return this.emitFaults();
      case "vendor":
        if (msg.id !== "broadcom" && msg.id !== "marvell") return;
        this.stopAllStreams();
        this.meta.vendor = msg.id;
        this.resetOp(`vendor ${msg.id}`, () => this.sim.setVendor(msg.id));
        this.emit({ type: "meta", meta: this.meta, source: "session", destination: "all", status: "info" });
        return this.termOut([{ text: `# silicon profile → ${this.sim.vendor.label} (switch rebooted)`, tone: "info" }]);
      case "reset":
        this.stopAllStreams();
        this.resetOp("reset", () => this.sim.reset());
        return this.termOut([{ text: "# switch factory-reset (booted, default config)", tone: "info" }], true);
      case "window":
        this.sim.newTrafficWindow();
        return;
      case "stream.start":
        return this.startStream(msg.name, msg.spec, msg.limit);
      case "stream.stop":
      case "stream.resume": {
        const s = this.streams.get(msg.id);
        if (!s) return;
        s.running = msg.type === "stream.resume";
        if (s.running && s.limit && s.sent >= s.limit) s.sent = s.forwarded = s.dropped = s.toCpu = 0;
        this.emit({ type: "stream.state", stream: s, source: "traffic-generator", destination: `port:${s.spec.inPort}`, status: "info" });
        return this.ensureTimer();
      }
      case "stream.remove": {
        const s = this.streams.get(msg.id);
        if (!s) return;
        this.streams.delete(msg.id);
        this.emit({ type: "stream.state", stream: { ...s, running: false }, removed: true, source: "traffic-generator", destination: "", status: "info" });
        return this.ensureTimer();
      }
      case "capture.start":
        return this.startCapture(msg.mode, msg.cmd, "capture");
      case "capture.stop":
        return this.stopCapture(msg.id);
      case "capture.remove": {
        const c = this.captures.get(msg.id);
        if (!c) return;
        if (this.fg === msg.id) this.fg = undefined;
        this.captures.delete(msg.id);
        this.emit({ type: "capture.state", capture: { ...c.info, running: false }, removed: true, source: "capture", destination: "", status: "info" });
        return;
      }
    }
  }

  private transcript(): TermLine[] {
    return this.sim.transcript.flatMap((t) => [{ text: `${t.prompt} ${t.line}`, tone: "in" as const }, ...t.output.map((o) => ({ text: o, tone: (t.error ? "err" : "out") as TermLine["tone"] }))]);
  }

  private emitFaults() {
    this.emit({ type: "faults", faults: [...this.sim.faults], source: "debug", destination: "all", status: "info" });
  }

  private cli(line: string) {
    const echo: TermLine = { text: `${this.prompt} ${line}`, tone: "in" };
    if (this.fg) return this.termOut([{ text: line, tone: "in" }, { text: "(tcpdump is running in the foreground — press Ctrl+C to stop it)", tone: "info" }]);
    if (line.trim()) this.history = [...this.history.filter((h) => h !== line), line].slice(-100);
    if (/^\s*tcpdump\b/.test(line) && this.sim.mode.kind === "exec") {
      this.termOut([echo]);
      return this.startCapture("cpu", line.trim(), "terminal");
    }
    const r = this.sim.cli(line);
    if (r.clear) return this.termOut([], true);
    const out: TermLine[] = r.output.map((t) => ({ text: t, tone: r.error ? "err" : "out" }));
    this.termOut([echo, ...out]);
    this.emitSteps(r.steps);
    this.pumpCaptures();
  }

  /* -------------------------------------------------------------- capture */

  private startCapture(mode: CaptureMode, cmd: string, owner: CaptureInfo["owner"]) {
    const fail = (m: string) => (owner === "terminal" ? this.termOut([{ text: m, tone: "err" }]) : this.send({ type: "error", message: m }));
    const opts = parseTcpdump(cmd);
    if ("error" in opts) return fail(opts.error);
    if (mode !== "cpu" && (opts.iface === "eth0" || /^(Vlan|PortChannel)/.test(opts.iface))) return fail(`${mode} observation works on front-panel ports (EthernetN) or 'any'`);
    if (mode === "span" && opts.iface !== "any" && !Object.values(this.sim.st.dbs.HW_MIRROR).some((m) => m.dst === opts.iface))
      return fail(`no SPAN session mirrors to ${opts.iface} — create one first (mirror-session NAME destination ${opts.iface} source EthernetX)`);
    if ([...this.captures.values()].filter((c) => c.info.running).length >= this.limits.maxCaptures) return fail(`limit reached: at most ${this.limits.maxCaptures} running captures per session`);
    const info: CaptureInfo = { id: this.id("cap"), mode, cmd, iface: opts.iface, running: true, count: 0, startedAt: Date.now(), owner };
    const head =
      mode === "cpu"
        ? `tcpdump: listening on ${opts.iface}, link-type EN10MB (Ethernet), snapshot length 262144 bytes`
        : `[simulator ${mode === "span" ? "SPAN analyzer" : `ASIC ${mode} observer`}] on ${opts.iface} — instrumentation of the model, not something the switch CPU can see`;
    const rt: CaptureRt = { info, opts, points: POINTS[mode], lines: [head] };
    this.captures.set(info.id, rt);
    if (owner === "terminal") this.fg = info.id;
    this.emit({ type: "capture.state", capture: info, source: "capture", destination: mode === "cpu" ? "netdev" : "asic", status: "ok" });
    this.emit({ type: "capture", captureId: info.id, lines: [head], count: 0, source: "capture", destination: "capture", status: "ok" });
    if (owner === "terminal") this.termOut([{ text: head, tone: "out" }]);
  }

  private stopCapture(id: string) {
    const c = this.captures.get(id);
    if (!c || !c.info.running) return;
    c.info.running = false;
    const tail = [`${c.info.count} packets captured`, `${c.info.count} packets received by filter`, "0 packets dropped by kernel"];
    c.lines.push(...tail);
    this.emit({ type: "capture", captureId: id, lines: tail, count: c.info.count, source: "capture", destination: "capture", status: "ok" });
    this.emit({ type: "capture.state", capture: c.info, source: "capture", destination: "", status: "info" });
    if (this.fg === id) {
      this.fg = undefined;
      this.termOut([{ text: "^C", tone: "in" }, ...tail.map((text) => ({ text, tone: "out" as const }))]);
    }
  }

  /* --------------------------------------------------------------- streams */

  private startStream(name: string, spec: PacketSpec, limit: number) {
    if (this.streams.size >= this.limits.maxStreams) return this.send({ type: "error", message: `limit reached: at most ${this.limits.maxStreams} traffic streams per session` });
    const full = { ...defaultPacket, ...spec };
    const s: StreamInfo = { id: this.id("st"), name: name || describe(full), spec: full, pps: ppsFor(full.rateGbps, full.size), running: true, limit: Math.max(0, Math.floor(limit || 0)), sent: 0, forwarded: 0, dropped: 0, toCpu: 0, startedAt: Date.now() };
    this.streams.set(s.id, s);
    this.emit({ type: "stream.state", stream: s, source: "traffic-generator", destination: `port:${full.inPort}`, status: "ok" });
    this.ensureTimer();
    this.tick();
  }

  stopAllStreams() {
    for (const s of this.streams.values())
      if (s.running) {
        s.running = false;
        this.emit({ type: "stream.state", stream: s, source: "traffic-generator", destination: "", status: "info" });
      }
    this.ensureTimer();
  }

  ensureTimer() {
    const need = this.busy;
    if (need && !this.timer) this.timer = setInterval(() => this.tick(), this.limits.tickMs);
    if (!need && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!need) this.lastTick = undefined;
  }

  /** One traffic window: every running stream injects one aggregated batch (counters stay exact). */
  tick() {
    const running = [...this.streams.values()].filter((s) => s.running);
    if (!running.length) return this.ensureTimer();
    this.sim.newTrafficWindow();
    // real elapsed time, so throttled timers (background browser tabs) still send the right packet count
    const now = Date.now();
    const dt = Math.min(60, Math.max(0.05, (now - (this.lastTick ?? now - this.limits.tickMs)) / 1000));
    this.lastTick = now;
    for (const s of running) {
      let n = Math.max(1, Math.round(s.pps * dt));
      if (s.limit) n = Math.min(n, s.limit - s.sent);
      if (n <= 0) continue;
      const r = this.sim.packetBatch({ ...s.spec, count: n }, s.id);
      const merged = new Map<string, DbDiff>();
      for (const st of r.steps)
        for (const d of st.diffs) {
          const k = `${d.db}\u0000${d.key}`;
          const prev = merged.get(k);
          merged.set(k, prev?.op === "add" ? { ...d, op: d.row === null ? "del" : "add" } : d);
        }
      const counters = [...r.steps].reverse().find((x) => x.counters)?.counters;
      const res = r.result;
      const nodes = [`port:${s.spec.inPort}`, "phy", "serdes", "macpcs", "asic", ...(res.egress.length ? ["macpcs", "serdes", "phy", `port:${res.egress[0]}`] : res.cpu ? ["pcie", "cpu"] : [])];
      const asic = [...new Set(r.steps.flatMap((x) => x.asic ?? []))];
      const kind: FlowKind = res.decision === "dropped" ? "error" : res.decision === "trapped" ? "cpu" : "data";
      const batch: TrafficBatch = { streamId: s.id, count: n, decision: res.decision, egress: res.egress, drops: res.drops, cpu: res.cpu, sampled: res.sampled, nodes, extra: res.egress.map((p) => `port:${p}`), asic };
      s.sent += n;
      if (res.decision === "dropped") s.dropped += n;
      else {
        s.dropped += res.drops;
        if (res.egress.length) s.forwarded += n - res.drops;
        if (res.cpu) s.toCpu += n;
      }
      s.lastDecision = res.decision + (res.dropReason ? `: ${res.dropReason}` : "");
      if (s.limit && s.sent >= s.limit) s.running = false;
      this.emit({ type: "traffic", batch, kind, diffs: [...merged.values()], counters, packetId: r.packetId, traceId: s.id, source: `port:${s.spec.inPort}`, destination: res.egress[0] ? `port:${res.egress[0]}` : res.cpu ? "cpu" : "asic", status: kind === "error" ? "drop" : "ok" });
      this.emit({ type: "stream.state", stream: s, source: "traffic-generator", destination: "", status: "info" });
    }
    this.pumpCaptures();
    this.ensureTimer();
  }

  /** Replace the switch with a saved snapshot (keeps terminal, streams stop). */
  restore(sim: SavedSim, label: string) {
    this.stopAllStreams();
    this.sim = ArchSim.fromJSON(sim, { snapshots: false });
    this.meta.vendor = this.sim.vendor.id;
    this.obsSeen = this.sim.st.obsSeq;
    this.emit({ type: "reset", reason: label, state: this.liveState(), source: "session", destination: "all", status: "info" });
    this.emit({ type: "meta", meta: this.meta, source: "session", destination: "all", status: "info" });
    this.termOut([{ text: `# ${label}`, tone: "info" }]);
  }
}
