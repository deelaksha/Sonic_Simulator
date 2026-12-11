/**
 * ArchSim — the facade the UI and tests drive. One state, one step log:
 * CLI commands, packets and scenarios all append Steps (each with a snapshot +
 * DB diffs) to the same log, so the player, the inspector and the hardware
 * tables always agree.
 */
import { runBoot, runOnie } from "./boot";
import { CliOut, EXEC, Mode, Txn, interpret, prompt } from "./cli";
import { describe, injectPacket, PacketResult } from "./packet";
import { FAULT_BY_ID } from "./faults";
import { Change, Ctx, HANDLERS, pollCounters } from "./pipeline";
import { Op, SCENARIOS, Scenario, defaultPacket } from "./scenarios";
import { Journal, Recorder, SimState, delRow, emptyCounters, newState, setRow } from "./state";
import { Counters, DB_NAMES, Dbs, FaultId, PacketSpec, Step } from "./types";
import { VENDORS, VendorProfile } from "./vendors";

const MAX_LOG = 4000;

function fmtChange(c: Change): string {
  return c.op === "del" ? `DEL ${c.table}|${c.key}` : `HSET ${c.table}|${c.key} ${Object.entries(c.fields ?? {}).map(([a, b]) => `${a} ${b}`).join(" ") || "NULL NULL"}`;
}

/** bad_transformer: the xfmr callback maps to the wrong key / value. */
function mangle(c: Change): Change {
  if (c.op !== "set") return c;
  const f = { ...(c.fields ?? {}) };
  const bumpIp = (ip: string) => ip.replace(/(\d+)(\/\d+)?$/, (_, n: string, l = "") => `${(Number(n) + 1) % 255}${l}`);
  switch (c.table) {
    case "VLAN_MEMBER":
      return { ...c, fields: { ...f, tagging_mode: f.tagging_mode === "tagged" ? "untagged" : "tagged" } };
    case "VLAN": {
      const vid = Number(c.key.slice(4));
      const bad = vid >= 10 ? Math.floor(vid / 10) : vid + 1;
      return { ...c, key: `Vlan${bad}`, fields: { vlanid: String(bad) } };
    }
    case "PORT":
      return f.admin_status ? { ...c, fields: { ...f, admin_status: f.admin_status === "up" ? "down" : "up" } } : c;
    case "ACL_RULE":
      return f.PACKET_ACTION ? { ...c, fields: { ...f, PACKET_ACTION: f.PACKET_ACTION === "DROP" ? "FORWARD" : "DROP" } } : c;
    case "STATIC_ROUTE":
      return { ...c, fields: { ...f, nexthop: bumpIp(f.nexthop) } };
    case "INTERFACE":
    case "VLAN_INTERFACE":
    case "PORTCHANNEL_INTERFACE":
      return c.key.includes("|") ? { ...c, key: `${c.key.split("|")[0]}|${bumpIp(c.key.split("|")[1])}` } : c;
    case "SFLOW_SESSION":
      return { ...c, fields: { ...f, sample_rate: String(Number(f.sample_rate) * 10) } };
    default:
      return c;
  }
}

function runTxn(ctx: Ctx, txn: Txn): string[] {
  const { rec, st, faults } = ctx;
  rec.step({ kind: "control", title: `KLISH parses "${txn.cmd}"`, detail: "Matched in the KLISH XML command tree; every parameter is type-checked (ranges, IP formats). The Python actioner then builds a RESTCONF request — KLISH never touches redis itself.", nodes: ["klish"], code: `actioner: ${txn.actioner}.py` });
  rec.step({ kind: "control", title: `RESTCONF ${txn.method} → translib`, detail: "The REST server authenticates the call and hands the YANG path to translib, which opens a DB transaction.", nodes: ["klish", "restconf", "translib"], code: `${txn.method} ${txn.path}${txn.body ? `\n${txn.body}` : ""}` });
  const bad = faults.has("bad_transformer");
  const changes = bad ? txn.changes.map(mangle) : txn.changes;
  const wrong = bad && JSON.stringify(changes) !== JSON.stringify(txn.changes);
  rec.step({
    kind: wrong ? "error" : "control",
    fault: wrong ? "bad_transformer" : undefined,
    title: wrong ? "Transformer emits WRONG CONFIG_DB data" : "Transformer maps the YANG request → CONFIG_DB keys",
    detail: wrong
      ? `INJECTED: the xfmr callback produced different keys/values than requested. Intended:\n${txn.changes.map(fmtChange).join("\n")}`
      : "Annotation-driven transformer callbacks (xfmr_*.go) convert the OpenConfig/sonic YANG payload into CONFIG_DB table/key/field operations.",
    nodes: ["translib", "yang", "xfmr"],
    code: changes.map(fmtChange).join("\n") || "(no change)",
  });
  if (txn.cvlError || faults.has("cli_validation")) {
    const msg = txn.cvlError ?? "%Error: Validation failed (CVL_SEMANTIC_ERROR) — injected CVL failure";
    rec.step({
      kind: "error",
      fault: txn.cvlError ? undefined : "cli_validation",
      title: "CVL rejects the transaction",
      detail: `${msg.replace(/^%Error: /, "")}. translib aborts the transaction: nothing is written to CONFIG_DB and no daemon is involved.`,
      nodes: ["xfmr", "cvl"],
      code: `CVL_SEMANTIC_DEPENDENT_DATA_MISSING / CVL_SEMANTIC_ERROR\n${msg}`,
    });
    rec.step({ kind: "error", title: "Error returned to the CLI", detail: "HTTP 400 → the actioner prints the error.", nodes: ["cvl", "translib", "restconf", "klish"] });
    return [msg];
  }
  rec.step({ kind: "control", title: "CVL validation passed", detail: `CONFIG_DB-shaped data checked against sonic-*.yang: types, ranges, leafref dependencies and must/when rules for ${[...new Set(changes.map((c) => c.table))].join(", ") || "—"}.`, nodes: ["xfmr", "cvl"] });
  if (faults.has("missing_configdb")) {
    rec.step({ kind: "error", fault: "missing_configdb", title: "CONFIG_DB write lost — but the CLI reports success", detail: "translib returned 204 No Content, yet the redis write never landed. No keyspace notification fires, so no daemon reacts.", nodes: ["translib", "config_db"], code: changes.map(fmtChange).join("\n") });
    return [];
  }
  rec.step(
    { kind: "db", title: `translib commits ${changes.length} change${changes.length === 1 ? "" : "s"} to CONFIG_DB`, detail: "Written atomically (MULTI/EXEC). Redis keyspace notifications wake every subscriber of these tables.", nodes: ["cvl", "translib", "config_db"], code: changes.map(fmtChange).join("\n") },
    () => {
      for (const c of changes) {
        const k = `${c.table}|${c.key}`;
        if (c.op === "del") delRow(st, "CONFIG_DB", k);
        else setRow(st, "CONFIG_DB", k, Object.keys(c.fields ?? {}).length ? c.fields! : { NULL: "NULL" });
      }
    },
  );
  rec.step({ kind: "control", title: "204 No Content — the CLI prompt returns now", detail: "The CLI is done as soon as CONFIG_DB is written. Everything below happens asynchronously in SWSS, syncd and the ASIC — a command can 'succeed' and still fail later.", nodes: ["translib", "restconf", "klish"] });
  for (const c of changes) HANDLERS[c.table]?.(ctx, c);
  return [];
}

export interface CliResult {
  output: string[];
  steps: Step[];
  error: boolean;
  clear?: boolean;
  prompt: string;
}

export interface TranscriptEntry {
  prompt: string;
  line: string;
  output: string[];
  error: boolean;
}

/** Everything needed to rebuild a switch exactly (server persistence / export / snapshots). */
export interface SavedSim {
  v: 1;
  vendor: VendorProfile["id"];
  faults: FaultId[];
  mode: Mode;
  idSeq: number;
  st: Pick<SimState, "dbs" | "counters" | "routerMac" | "powered" | "observations" | "obsSeq" | "pendingRoutes" | "qosWindow" | "packetSeq">;
}

export interface SimOptions {
  /** keep full per-step snapshots (default true; the server turns them off and ships diffs) */
  snapshots?: boolean;
}

export class ArchSim {
  st!: SimState;
  /** Non-silent commands / packets of the last scenario or reproduction, for the terminal. */
  transcript: TranscriptEntry[] = [];
  vendor: VendorProfile;
  faults = new Set<FaultId>();
  log: Step[] = [];
  mode: Mode = EXEC;
  private journal!: Journal;
  private pktSeq = 0;
  /** never reset: makes packet / trace IDs unique for the lifetime of a session */
  private idSeq = 0;
  private snapshots: boolean;
  /** One-shot hook run just before the next recorded step mutates state (server: capture the base state). */
  baseHook?: () => void;

  constructor(vendor: VendorProfile["id"] = "broadcom", opts: SimOptions = {}) {
    this.vendor = VENDORS[vendor];
    this.snapshots = opts.snapshots !== false;
    this.reset();
  }

  toJSON(): SavedSim {
    const { dbs, counters, routerMac, powered, observations, obsSeq, pendingRoutes, qosWindow, packetSeq } = this.st;
    return { v: 1, vendor: this.vendor.id, faults: [...this.faults], mode: this.mode, idSeq: this.idSeq, st: structuredClone({ dbs, counters, routerMac, powered, observations, obsSeq, pendingRoutes, qosWindow, packetSeq }) };
  }

  static fromJSON(j: SavedSim, opts: SimOptions = {}): ArchSim {
    const sim = new ArchSim(j.vendor, opts);
    sim.st = { ...newState(), ...structuredClone(j.st), touched: [], dirty: new Set(DB_NAMES) };
    sim.journal = { st: sim.st, last: null, nextId: 1, snapshots: sim.snapshots };
    sim.faults = new Set(j.faults);
    sim.mode = j.mode;
    sim.idSeq = j.idSeq;
    sim.log = [];
    return sim;
  }

  /** Live tables + counters (what a freshly connected client starts from). */
  liveState(): { dbs: Dbs; counters: Counters } {
    return { dbs: this.st.dbs, counters: this.st.counters };
  }

  nextId(prefix: string): string {
    return `${prefix}-${++this.idSeq}`;
  }

  private ctx(rec: Recorder, faults = this.faults): Ctx {
    return { st: this.st, v: this.vendor, faults, rec };
  }

  /** Fresh switch. `powered` runs the boot silently so the switch starts ready. */
  reset(powered = true): void {
    this.st = newState();
    this.journal = { st: this.st, last: null, nextId: this.journal?.nextId ?? 1, snapshots: this.snapshots };
    this.log = [];
    this.mode = EXEC;
    this.pktSeq = 0;
    this.transcript = [];
    if (powered) this.run("boot", (c) => runBoot(c), true, new Set());
  }

  setVendor(id: VendorProfile["id"]): void {
    this.vendor = VENDORS[id];
    this.reset();
  }

  private run<T>(group: string, fn: (ctx: Ctx) => T, muted = false, faults = this.faults, trace: { traceId?: string; packetId?: string } = {}, keepLog = true): { value: T; steps: Step[] } {
    const rec = new Recorder(this.journal, group, trace);
    rec.muted = muted;
    if (!muted)
      rec.onFirst = () => {
        const h = this.baseHook;
        this.baseHook = undefined;
        h?.();
      };
    this.st.trace = { packetId: trace.packetId ?? "", traceId: trace.traceId ?? "" };
    const value = fn(this.ctx(rec, faults));
    if (keepLog) this.log.push(...rec.steps);
    if (this.log.length > MAX_LOG) this.log = this.log.slice(-MAX_LOG);
    return { value, steps: rec.steps };
  }

  get prompt(): string {
    return prompt(this.mode);
  }

  cli(line: string, muted = false): CliResult {
    const out: CliOut = interpret(this.st, this.vendor, this.mode, line);
    const trace = { traceId: this.nextId("cmd") };
    let steps: Step[] = [];
    let output = out.output;
    let error = !!out.parseError || output.some((l) => l.startsWith("%Error"));
    if (out.parseError) {
      steps = this.run(`cli: ${line}`, (c) =>
        c.rec.step({ kind: "error", title: `KLISH rejects "${line.trim()}"`, detail: "The input does not match the command tree or a parameter fails its type/range check. Nothing is sent to the management framework.", nodes: ["klish"] }),
        muted,
        this.faults,
        trace,
      ).steps;
    } else if (out.txn) {
      const r = this.run(`cli: ${line}`, (c) => runTxn(c, out.txn!), muted, this.faults, trace);
      steps = r.steps;
      output = [...output, ...r.value];
      error = r.value.length > 0;
    } else if (out.clearCounters) {
      this.st.counters = emptyCounters();
      this.st.qosWindow = {};
      steps = this.run("clear counters", (c) => pollCounters(c), muted, this.faults, trace).steps;
    }
    if (out.mode && !error) this.mode = out.mode;
    return { output, steps, error, clear: out.clear, prompt: this.prompt };
  }

  packet(spec: Partial<PacketSpec>, muted = false): { result: PacketResult; steps: Step[]; packetId: string } {
    const full = { ...defaultPacket, ...spec };
    const packetId = this.nextId("pkt");
    const r = this.run(`packet #${++this.pktSeq} ${packetId}: ${full.protocol} on ${full.inPort}`, (c) => injectPacket(c, full), muted, this.faults, { packetId, traceId: packetId });
    return { result: r.value, steps: r.steps, packetId };
  }

  /** One aggregated batch of a traffic stream: same forwarding logic, steps are returned but not kept in the log. */
  packetBatch(spec: PacketSpec, streamId: string): { result: PacketResult; steps: Step[]; packetId: string } {
    const packetId = this.nextId(`${streamId}.b`);
    const r = this.run(`stream ${streamId}`, (c) => injectPacket(c, spec), false, this.faults, { packetId, traceId: streamId }, false);
    return { result: r.value, steps: r.steps, packetId };
  }

  /** Start the traffic window over (QoS congestion is computed per window). */
  newTrafficWindow(): void {
    this.st.qosWindow = {};
  }

  scenario(id: string): Step[] {
    const sc: Scenario | undefined = SCENARIOS.find((s) => s.id === id);
    if (!sc) return [];
    if (id === "boot") {
      this.reset(false);
      return this.run("Power-on and SONiC boot", (c) => runBoot(c), false, new Set()).steps;
    }
    this.reset();
    if (id === "onie") return this.run("ONIE install & recovery", (c) => runOnie(c)).steps;
    this.runOps(sc.ops);
    return this.log;
  }

  private runOps(ops: Op[]): void {
    for (const op of ops) {
      if ("c" in op) {
        const p = this.prompt;
        const r = this.cli(op.c, !!op.q);
        if (!op.q) this.transcript.push({ prompt: p, line: op.c, output: r.output, error: r.error });
      } else if ("p" in op) {
        const r = this.packet(op.p, !!op.q).result;
        if (!op.q)
          this.transcript.push({
            prompt: "pktgen>",
            line: describe({ ...defaultPacket, ...op.p }),
            output: [`${r.decision}${r.egress.length ? ` → ${r.egress.join(", ")}` : ""}${r.dropReason ? ` (${r.dropReason})` : ""}${r.cpu ? ` · CPU: ${r.cpu}` : ""}${r.sampled ? ` · ${r.sampled} sFlow sample(s)` : ""}`],
            error: r.decision === "dropped",
          });
      } else this.newTrafficWindow();
    }
  }

  /** Fresh switch, clean setup WITHOUT faults, then the reproduction WITH the chosen fault enabled. */
  reproduce(id: FaultId): void {
    const keep = new Set(this.faults);
    this.reset();
    this.faults = new Set();
    this.runOps(FAULT_BY_ID[id].repro.setup.map((o) => ({ ...o, q: true })));
    this.faults = new Set([...keep, id]);
    this.runOps(FAULT_BY_ID[id].repro.ops);
  }
}
