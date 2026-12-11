"use client";
/**
 * UI store for the architecture lab: wraps one ArchSim engine plus the player
 * (current step index + animation progress). Every view renders the snapshot of
 * the current step, so canvas, inspector, tables and counters can never drift.
 */
import { create } from "zustand";
import { ArchSim } from "./engine";
import type { PacketResult } from "./packet";
import { defaultPacket } from "./scenarios";
import type { FaultId, PacketSpec, Snapshot, Step, ViewMode } from "./types";
import type { VendorProfile } from "./vendors";

export interface TermLine {
  text: string;
  tone: "in" | "out" | "err" | "info";
}

const BANNER: TermLine[] = [
  { text: "SIMULATED SONiC TERMINAL — commands run against an educational model, not a real switch (DUT).", tone: "info" },
  { text: "Try: configure terminal · vlan 100 · exit · interface Ethernet8 · switchport access Vlan 100 · end · show vlan brief   ('?' for help)", tone: "info" },
];

const STEP_MS = 1150;

function transcriptLines(sim: ArchSim): TermLine[] {
  return sim.transcript.flatMap((t) => [{ text: `${t.prompt} ${t.line}`, tone: "in" as const }, ...t.output.map((o) => ({ text: o, tone: t.error ? ("err" as const) : ("out" as const) }))]);
}

interface ArchState {
  sim: ArchSim;
  version: number;
  log: Step[];
  index: number;
  progress: number;
  playing: boolean;
  speed: number;
  view: ViewMode;
  selected: string | null;
  scenarioId: string | null;
  term: TermLine[];
  history: string[];
  prompt: string;
  packet: PacketSpec;
  lastPacket?: PacketResult;
  kindFilter: Record<string, boolean>;

  runCli(line: string): void;
  sendPacket(spec?: Partial<PacketSpec>): void;
  setPacket(p: Partial<PacketSpec>): void;
  newTrafficWindow(): void;
  runScenario(id: string): void;
  reproduce(id: FaultId): void;
  setVendor(id: VendorProfile["id"]): void;
  toggleFault(id: FaultId): void;
  resetSwitch(): void;
  clearTerm(): void;

  play(): void;
  pause(): void;
  stepBy(d: number): void;
  restart(): void;
  seek(i: number): void;
  setSpeed(s: number): void;
  tick(dtMs: number): void;
  setView(v: ViewMode): void;
  select(id: string | null): void;
  toggleKind(k: string): void;
}

export const useArch = create<ArchState>((set, get) => {
  /** New steps were appended: jump to the first of them and play. */
  const appended = (firstNew: number, extra: Partial<ArchState> = {}) => {
    const { sim } = get();
    const log = [...sim.log];
    set({
      log,
      version: get().version + 1,
      index: Math.min(Math.max(0, firstNew), Math.max(0, log.length - 1)),
      progress: 0,
      playing: log.length > firstNew,
      prompt: sim.prompt,
      ...extra,
    });
  };

  return {
    sim: new ArchSim("broadcom"),
    version: 0,
    log: [],
    index: 0,
    progress: 0,
    playing: false,
    speed: 1,
    view: "combined",
    selected: "asic",
    scenarioId: null,
    term: BANNER,
    history: [],
    prompt: "sonic#",
    packet: { ...defaultPacket },
    kindFilter: { control: true, data: true, db: true, cpu: true, error: true },

    runCli(line) {
      const { sim, term, history, prompt } = get();
      const before = sim.log.length;
      const r = sim.cli(line);
      const echo: TermLine = { text: `${prompt} ${line}`, tone: "in" };
      const out: TermLine[] = r.output.map((t) => ({ text: t, tone: r.error ? "err" : "out" }));
      if (r.steps.length && !r.error) out.push({ text: `  ↳ ${r.steps.length} simulation steps — watch them on the diagram / timeline`, tone: "info" });
      const nextTerm = r.clear ? [] : [...term, echo, ...out].slice(-600);
      const nextHist = line.trim() ? [...history.filter((h) => h !== line), line].slice(-100) : history;
      if (r.steps.length) appended(sim.log.length - r.steps.length, { term: nextTerm, history: nextHist });
      else set({ term: nextTerm, history: nextHist, prompt: sim.prompt, version: get().version + 1, log: before === sim.log.length ? get().log : [...sim.log] });
    },

    sendPacket(spec) {
      const { sim, packet } = get();
      const p = { ...packet, ...spec };
      const r = sim.packet(p);
      appended(sim.log.length - r.steps.length, { lastPacket: r.result });
    },
    setPacket: (p) => set({ packet: { ...get().packet, ...p } }),
    newTrafficWindow() {
      get().sim.newTrafficWindow();
      set({ version: get().version + 1 });
    },

    runScenario(id) {
      const { sim } = get();
      sim.scenario(id);
      appended(0, { scenarioId: id, term: [...BANNER, { text: `# scenario "${id}": switch reset, setup applied silently, then these ran:`, tone: "info" }, ...transcriptLines(sim)], lastPacket: undefined });
    },
    reproduce(id) {
      const { sim } = get();
      sim.reproduce(id);
      appended(0, { scenarioId: null, term: [...BANNER, { text: `# fault "${id}" reproduced: clean setup without the fault, then these ran WITH it:`, tone: "info" }, ...transcriptLines(sim)], lastPacket: undefined });
    },
    setVendor(id) {
      const { sim, scenarioId } = get();
      sim.setVendor(id);
      if (scenarioId) get().runScenario(scenarioId);
      else appended(0, { term: [...get().term, { text: `# vendor profile → ${sim.vendor.label} (switch reset)`, tone: "info" }] });
    },
    toggleFault(id) {
      const { sim } = get();
      if (sim.faults.has(id)) sim.faults.delete(id);
      else sim.faults.add(id);
      set({ version: get().version + 1 });
    },
    resetSwitch() {
      get().sim.reset();
      appended(0, { scenarioId: null, term: [...BANNER, { text: "# switch reset (booted, factory config)", tone: "info" }], lastPacket: undefined });
    },
    clearTerm: () => set({ term: [] }),

    play() {
      const { log, index } = get();
      if (!log.length) return;
      if (index >= log.length - 1 && get().progress >= 1) set({ index: 0, progress: 0 });
      set({ playing: true });
    },
    pause: () => set({ playing: false }),
    stepBy(d) {
      const { log, index } = get();
      if (!log.length) return;
      set({ playing: false, index: Math.min(log.length - 1, Math.max(0, index + d)), progress: 1 });
    },
    restart: () => set({ index: 0, progress: 0, playing: get().log.length > 0 }),
    seek: (i) => set({ index: Math.min(get().log.length - 1, Math.max(0, i)), progress: 1, playing: false }),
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

/** The snapshot every view renders: the current step's, or live state if the log is empty. */
export function useSnapshot(): Snapshot {
  const step = useArch((s) => s.log[s.index]);
  const sim = useArch((s) => s.sim);
  useArch((s) => s.version);
  return step?.snapshot ?? { dbs: sim.st.dbs, counters: sim.st.counters };
}

export const useStep = (): Step | undefined => useArch((s) => s.log[s.index]);
