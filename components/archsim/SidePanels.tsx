"use client";
import { useMemo, useState } from "react";
import { COMPONENTS, CompKind, compName } from "@/lib/archsim/catalog";
import { FAULTS } from "@/lib/archsim/faults";
import { SCENARIOS } from "@/lib/archsim/scenarios";
import { useArch } from "@/lib/archsim/store";
import { ask } from "@/components/ui/kit";
import { KIND_STYLE } from "./theme";

export function ScenarioPanel() {
  const run = useArch((s) => s.runScenario);
  const current = useArch((s) => s.scenarioId);
  const cats = [...new Set(SCENARIOS.map((s) => s.category))];
  const sc = SCENARIOS.find((s) => s.id === current);
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {cats.map((cat) => (
          <div key={cat} className="mb-2">
            <div className="panel-title mb-1 px-1">{cat}</div>
            {SCENARIOS.filter((s) => s.category === cat).map((s) => (
              <button
                key={s.id}
                onClick={async () => (await ask({ title: `Run “${s.title}”?`, body: "It starts from a freshly reset switch, for every connected tab. Save a snapshot first if you want to keep the present state.", actions: [{ id: "yes", label: "Reset and run", tone: "primary" }] })) && run(s.id)}
                className={`mb-1 flex w-full items-start gap-2 rounded border px-2 py-1.5 text-left text-xs transition-colors ${current === s.id ? "border-accent-2/70 bg-accent-2/10 text-accent-2" : "border-edge bg-panel-2 text-fg2 hover:border-accent-2/60"}`}
              >
                <span className="mt-px w-5 shrink-0 text-right tabular-nums text-faint">{s.n}</span>
                <span>{s.title}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
      {sc && (
        <div className="max-h-[45%] shrink-0 overflow-auto border-t border-edge bg-panel-2/60 p-2 text-xs">
          <div className="mb-1 font-semibold text-fg">
            {sc.n}. {sc.title}
          </div>
          <p className="mb-1.5 text-fg2">{sc.summary}</p>
          <ul className="list-disc space-y-0.5 pl-4 text-muted">
            {sc.learn.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const KIND_ORDER: CompKind[] = ["hw", "fw", "sw", "db"];

export function ExplorerPanel() {
  const [q, setQ] = useState("");
  const selected = useArch((s) => s.selected);
  const select = useArch((s) => s.select);
  const v = useArch((s) => s.vendor);
  const list = useMemo(() => {
    const t = q.toLowerCase();
    return COMPONENTS.filter((c) => !c.id.startsWith("port:") || c.id === "port:Ethernet0").filter((c) => !t || `${c.name} ${c.summary} ${c.group}`.toLowerCase().includes(t));
  }, [q]);
  return (
    <div className="flex h-full flex-col">
      <div className="p-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search components…" aria-label="Search components" className="w-full rounded border border-edge bg-panel-2 px-2 py-1 text-xs text-fg outline-none focus:border-accent-2" />
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {KIND_ORDER.map((k) => {
          const items = list.filter((c) => c.kind === k);
          if (!items.length) return null;
          return (
            <div key={k} className="mb-2">
              <div className="mb-1 flex items-center gap-1.5 px-1">
                <span className="h-2.5 w-2.5 rounded-sm border" style={{ background: KIND_STYLE[k].fill, borderColor: KIND_STYLE[k].stroke }} />
                <span className="panel-title">{KIND_STYLE[k].label}</span>
              </div>
              {items.map((c) => (
                <button key={c.id} onClick={() => select(c.id)} className={`mb-0.5 block w-full truncate rounded px-2 py-1 text-left text-xs ${selected === c.id ? "bg-accent-2/15 text-accent-2" : "text-fg2 hover:bg-panel-3"}`} title={c.summary}>
                  {c.id === "port:Ethernet0" ? "Front-panel ports (Ethernet0 …)" : compName(c.id, v)}
                  <span className="ml-1.5 text-[10px] text-faint">{c.group}</span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function FaultPanel() {
  const faults = useArch((s) => s.faults);
  const vendor = useArch((s) => s.vendor);
  const toggle = useArch((s) => s.toggleFault);
  const reproduce = useArch((s) => s.reproduce);
  const select = useArch((s) => s.select);

  return (
    <div className="h-full overflow-auto p-2 text-xs">
      <p className="mb-2 rounded border border-edge bg-panel-2 p-2 text-[11px] text-muted">
        Toggle a fault, then run any command, packet or scenario — or press <b className="text-fg">Reproduce</b>. The red step shows where the flow stops, the responsible component, the root cause and the debug commands.
        {faults.length > 0 && <span className="mt-1 block text-red-300">{faults.length} fault(s) active</span>}
      </p>
      {FAULTS.map((f) => {
        const on = faults.includes(f.id);
        return (
          <div key={f.id} className={`mb-1.5 rounded border p-2 ${on ? "border-red-500/70 bg-red-500/10" : "border-edge bg-panel-2"}`}>
            <div className="flex items-center gap-2">
              <label className="flex flex-1 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={on} onChange={() => toggle(f.id)} className="accent-red-500" />
                <span className={`font-semibold ${on ? "text-red-300" : "text-fg"}`}>{f.name}</span>
              </label>
              <button onClick={async () => (await ask({ title: `Reproduce “${f.name}”?`, body: "The switch is reset, for every connected tab, and a short setup is replayed.", actions: [{ id: "yes", label: "Reset and reproduce", tone: "primary" }] })) && reproduce(f.id)} className="rounded border border-red-500/50 px-1.5 py-0.5 text-[10px] text-red-300 hover:bg-red-500/20">
                Reproduce
              </button>
            </div>
            <div className="mt-1 text-[11px] text-muted">
              {f.appliesTo === "config" ? "config path" : "data path"} ·{" "}
              <button className="underline hover:text-accent-2" onClick={() => select(f.component)}>
                {compName(f.component, vendor)}
              </button>
            </div>
            <div className="mt-0.5 text-[11px] text-fg2">{f.symptom}</div>
          </div>
        );
      })}
    </div>
  );
}
