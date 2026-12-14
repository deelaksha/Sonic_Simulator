"use client";
import { useMemo, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { SONIC_FEATURES, FEATURE_GROUPS, SonicFeature } from "@/lib/sonic/feature-registry";
import { implementedSonicFeatures } from "@/lib/commands/sonic";
import { allMissions } from "@/lib/missions";
import { getLab } from "@/lib/labs";
import { useLabStore } from "@/lib/store/lab-store";
import { openLab } from "@/components/shell/open-lab";

/** Other ready topologies of the same feature. */
const VARIANTS: Record<string, { id: string; label: string }[]> = {
  dhcp: [{ id: "dhcprelay", label: "With a relay, server in another subnet" }],
  ntp: [{ id: "ntp-upstream", label: "Time from the internet" }],
  dns: [{ id: "dns-upstream", label: "Public DNS over the internet" }],
};
type Status = "Implemented" | "Partial" | "Planned";
const STATUS_CLS: Record<Status, string> = { Implemented: "text-green-400", Partial: "text-amber-400", Planned: "text-faint" };
const LEVEL = { beginner: "Beginner", intermediate: "Intermediate", advanced: "Advanced" } as const;

export function SonicFeaturePanel() {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const features = useMemo(() => {
    const commands = new Set(implementedSonicFeatures());
    return SONIC_FEATURES.map((f) => {
      const lab = !!getLab(f.id) || commands.has(f.id);
      const status: Status = !lab ? "Planned" : f.status === "implemented" ? "Implemented" : "Partial";
      const missions = allMissions().filter((m) => m.labId === f.id);
      return { f, lab, status, missions };
    });
  }, []);
  const q = query.trim().toLowerCase();
  const shown = features.filter(({ f }) => !q || `${f.label} ${f.id} ${f.description}`.toLowerCase().includes(q));
  return (
    <div className="p-3">
      <label className="relative block">
        <Search size={13} className="absolute left-2.5 top-2 text-faint" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search features" aria-label="Search features" className="w-full rounded-md border border-edge bg-panel-2 py-1.5 pl-8 pr-2 text-xs text-fg" />
      </label>
      {!shown.length && <p className="mt-4 text-center text-xs text-muted">No feature matches “{query}”.</p>}
      {FEATURE_GROUPS.map((g) => {
        const rows = shown.filter((x) => x.f.group === g.group);
        if (!rows.length) return null;
        return (
          <section key={g.group} className="mt-4">
            <h3 className="mb-1 text-[11px] font-medium text-muted">{g.label}</h3>
            <div className="divide-y divide-edge rounded-md border border-edge bg-panel-2">
              {rows.map((x) => (
                <div key={x.f.id}>
                  <button onClick={() => setOpen(open === x.f.id ? null : x.f.id)} aria-expanded={open === x.f.id} className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-panel-3">
                    <ChevronRight size={12} className={`shrink-0 text-faint transition-transform ${open === x.f.id ? "rotate-90" : ""}`} />
                    <span className="flex-1 text-xs text-fg">{x.f.label}</span>
                    <span className={`text-[10.5px] ${STATUS_CLS[x.status]}`}>{x.status}</span>
                  </button>
                  {open === x.f.id && <Details {...x} />}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Details({ f, lab, missions }: { f: SonicFeature; lab: boolean; missions: ReturnType<typeof allMissions> }) {
  const load = (id: string) => openLab(() => useLabStore.getState().loadFeatureLab(id));
  return (
    <div className="space-y-2 px-2.5 pb-2.5 pl-6 text-[11px] leading-relaxed text-fg2">
      <p>{f.description}</p>
      {f.topology && <p className="text-muted">Topology: {f.topology}</p>}
      {lab ? (
        <div className="flex flex-col items-start gap-1">
          <button onClick={() => load(f.id)} className="btn-primary !px-2 !py-1 text-[11px]" title="Opens a fresh copy; loading it again resets it">
            Load lab
          </button>
          {VARIANTS[f.id]?.map((v) => (
            <button key={v.id} onClick={() => load(v.id)} className="btn !px-2 !py-1 text-[11px]">
              {v.label}
            </button>
          ))}
        </div>
      ) : (
        <p className="text-muted">Not simulated yet.</p>
      )}
      {missions.length > 0 && (
        <div>
          <div className="mb-1 text-muted">Guided exercises, with steps, hints and solution</div>
          {missions.map((m) => (
            <button key={m.id} onClick={() => openLab(() => useLabStore.getState().startMission(m.id))} className="flex w-full items-baseline gap-2 rounded px-1 py-0.5 text-left hover:bg-panel-3" title={m.summary}>
              <span className="flex-1 text-accent-2">{m.title}</span>
              <span className="shrink-0 text-[10px] text-muted">
                {m.kind === "troubleshoot" ? "Troubleshoot · " : ""}
                {LEVEL[m.level]}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
