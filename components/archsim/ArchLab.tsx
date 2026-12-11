"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useArch } from "@/lib/archsim/store";
import type { ViewMode } from "@/lib/archsim/types";
import { VENDORS } from "@/lib/archsim/vendors";
import { AsicView } from "./AsicView";
import { BoardView } from "./BoardView";
import { CliTerminal, PacketGenerator, Timeline } from "./BottomPanels";
import { ExplodedView } from "./ExplodedView";
import { Inspector } from "./Inspector";
import { PlayerBar, PlayerClock, StepCard } from "./Player";
import { ExplorerPanel, FaultPanel, ScenarioPanel } from "./SidePanels";
import { FLOW_COLOR, FLOW_LABEL, KIND_STYLE } from "./theme";

const VIEWS: [ViewMode, string][] = [
  ["combined", "Combined"],
  ["hardware", "Hardware"],
  ["software", "Software"],
  ["asic", "ASIC internals"],
  ["exploded", "Exploded"],
];

function useIsDesktop() {
  const [d, setD] = useState(true);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1024px)");
    const on = () => setD(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return d;
}

function Tabs<T extends string>({ tabs, cur, set }: { tabs: [T, string][]; cur: T; set(t: T): void }) {
  return (
    <div className="flex shrink-0 overflow-x-auto border-b border-edge bg-panel">
      {tabs.map(([t, l]) => (
        <button key={t} onClick={() => set(t)} className={`shrink-0 px-3 py-1.5 text-[11px] font-medium ${cur === t ? "border-b-2 border-accent-2 text-accent-2" : "text-[#8b98a5] hover:text-[#e6edf3]"}`}>
          {l}
        </button>
      ))}
    </div>
  );
}

function ViewSwitch() {
  const view = useArch((s) => s.view);
  const setView = useArch((s) => s.setView);
  return (
    <div className="flex overflow-hidden rounded border border-edge text-[11px]" role="tablist" aria-label="Diagram view">
      {VIEWS.map(([v, l]) => (
        <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`px-2.5 py-1 ${view === v ? "bg-accent-2/20 text-accent-2" : "bg-panel-2 text-[#8b98a5] hover:text-[#e6edf3]"}`}>
          {l}
        </button>
      ))}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-edge bg-panel px-2 py-1 text-[10px] text-[#c9d1d9]">
      {Object.entries(FLOW_COLOR).map(([k, c]) => (
        <span key={k} className="flex items-center gap-1">
          <span className="h-2 w-4 rounded-full" style={{ background: c }} />
          {FLOW_LABEL[k as keyof typeof FLOW_LABEL]}
        </span>
      ))}
      <span className="text-[#30363d]">|</span>
      {Object.values(KIND_STYLE).map((k) => (
        <span key={k.label} className="flex items-center gap-1">
          <span className="h-2.5 w-3 rounded-sm border" style={{ background: k.fill, borderColor: k.stroke }} />
          {k.label}
        </span>
      ))}
    </div>
  );
}

function Diagram() {
  const view = useArch((s) => s.view);
  return (
    <div className="flex h-full w-full flex-col">
      <div className="min-h-0 flex-1">{view === "asic" ? <AsicView /> : view === "exploded" ? <ExplodedView /> : <BoardView mode={view} />}</div>
      <Legend />
    </div>
  );
}

function Header({ compact }: { compact?: boolean }) {
  const sim = useArch((s) => s.sim);
  useArch((s) => s.version);
  const setVendor = useArch((s) => s.setVendor);
  const reset = useArch((s) => s.resetSwitch);
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-edge bg-panel px-3 py-2">
      <Link href="/" className="text-[11px] text-[#8b98a5] hover:text-accent-2">
        ← Topology lab
      </Link>
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold">SONiC Switch Architecture Lab</span>
        <span className="rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300" title="Everything here is an educational model. It does not emulate real ASIC silicon or talk to a SONiC DUT.">
          EDUCATIONAL SIMULATION
        </span>
      </div>
      {!compact && <ViewSwitch />}
      <div className="ml-auto flex items-center gap-2">
        <label className="flex items-center gap-1 text-[11px] text-[#8b98a5]">
          Silicon
          <select value={sim.vendor.id} onChange={(e) => setVendor(e.target.value as "broadcom" | "marvell")} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-[#e6edf3]" title="Vendor profile: pipeline order, stage names, SDK and drivers">
            {Object.values(VENDORS).map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        </label>
        {sim.faults.size > 0 && <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-red-300">{sim.faults.size} fault(s)</span>}
        <button onClick={reset} className="rounded border border-edge bg-panel-2 px-2 py-1 text-[11px] text-[#c9d1d9] hover:border-accent-2 hover:text-accent-2" title="Factory-reset the simulated switch">
          Reset switch
        </button>
      </div>
    </header>
  );
}

type Left = "scenarios" | "explorer" | "faults";
type Bottom = "terminal" | "packets" | "timeline";

function Desktop() {
  const [left, setLeft] = useState<Left>("scenarios");
  const [bottom, setBottom] = useState<Bottom>("terminal");
  return (
    <div className="flex h-screen flex-col bg-[#0b0e14] text-[#e6edf3]">
      <Header />
      <div className="flex min-h-0 flex-1">
        <aside className="flex w-64 shrink-0 flex-col border-r border-edge bg-panel">
          <Tabs<Left>
            tabs={[
              ["scenarios", "Scenarios"],
              ["explorer", "Explorer"],
              ["faults", "Faults"],
            ]}
            cur={left}
            set={setLeft}
          />
          <div className="min-h-0 flex-1">{left === "scenarios" ? <ScenarioPanel /> : left === "explorer" ? <ExplorerPanel /> : <FaultPanel />}</div>
        </aside>
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1">
            <Diagram />
          </div>
          <PlayerBar />
          <div className="flex h-[34%] min-h-[210px] flex-col border-t border-edge bg-panel">
            <Tabs<Bottom>
              tabs={[
                ["terminal", "Simulated CLI"],
                ["packets", "Packet generator"],
                ["timeline", "Event timeline"],
              ]}
              cur={bottom}
              set={setBottom}
            />
            <div className="min-h-0 flex-1">{bottom === "terminal" ? <CliTerminal /> : bottom === "packets" ? <PacketGenerator /> : <Timeline />}</div>
          </div>
        </main>
        <aside className="flex w-[24rem] shrink-0 flex-col border-l border-edge bg-panel xl:w-[27rem]">
          <div className="max-h-[46%] shrink-0 overflow-auto border-b border-edge">
            <StepCard />
          </div>
          <div className="min-h-0 flex-1">
            <Inspector />
          </div>
        </aside>
      </div>
    </div>
  );
}

type MTab = "switch" | "scenarios" | "cli" | "packets" | "inspect" | "timeline" | "faults";

function Mobile() {
  const [tab, setTab] = useState<MTab>("switch");
  const tabs: [MTab, string][] = [
    ["switch", "Switch"],
    ["scenarios", "Scenarios"],
    ["cli", "CLI"],
    ["packets", "Packets"],
    ["inspect", "Inspect"],
    ["timeline", "Timeline"],
    ["faults", "Faults"],
  ];
  return (
    <div className="flex h-[100dvh] flex-col bg-[#0b0e14] text-[#e6edf3]">
      <Header compact />
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === "switch" && (
          <div className="flex h-full flex-col">
            <div className="overflow-x-auto p-1.5">
              <ViewSwitch />
            </div>
            <div className="min-h-0 flex-1">
              <Diagram />
            </div>
            <div className="max-h-[38%] overflow-auto border-t border-edge bg-panel">
              <StepCard />
            </div>
          </div>
        )}
        {tab === "scenarios" && <ScenarioPanel />}
        {tab === "cli" && <CliTerminal />}
        {tab === "packets" && <PacketGenerator />}
        {tab === "inspect" && (
          <div className="flex h-full flex-col">
            <div className="max-h-[35%] overflow-auto border-b border-edge">
              <ExplorerPanel />
            </div>
            <div className="min-h-0 flex-1">
              <Inspector />
            </div>
          </div>
        )}
        {tab === "timeline" && <Timeline />}
        {tab === "faults" && <FaultPanel />}
      </div>
      <PlayerBar />
      <nav className="flex shrink-0 overflow-x-auto border-t border-edge bg-panel">
        {tabs.map(([t, l]) => (
          <button key={t} onClick={() => setTab(t)} className={`flex-1 shrink-0 px-1.5 py-2 text-[10.5px] ${tab === t ? "text-accent-2" : "text-[#8b98a5]"}`}>
            {l}
          </button>
        ))}
      </nav>
    </div>
  );
}

export function ArchLab() {
  const desktop = useIsDesktop();
  return (
    <>
      <PlayerClock />
      {desktop ? <Desktop /> : <Mobile />}
    </>
  );
}
