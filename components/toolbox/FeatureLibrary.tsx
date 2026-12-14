"use client";
/** Every feature with a ready lab: search, filter, read what it teaches, load it. What is not simulated is listed apart. */
import { useMemo, useState } from "react";
import { ChevronLeft, CircleCheck, GraduationCap, Map as MapIcon, Play, Search, Settings2 } from "lucide-react";
import { FEATURE_GROUPS, FeatureGroup, ROADMAP, SONIC_FEATURES, SonicFeature } from "@/lib/sonic/feature-registry";
import { allMissions } from "@/lib/missions";
import { useLabStore } from "@/lib/store/lab-store";
import { openLab } from "@/components/shell/open-lab";
import { Dialog } from "@/components/ui/kit";

/** Other ready topologies of the same feature. */
const VARIANTS: Record<string, { id: string; label: string }[]> = {
  dhcp: [{ id: "dhcprelay", label: "With a relay, server in another subnet" }],
  ntp: [{ id: "ntp-upstream", label: "Time from the internet" }],
  dns: [{ id: "dns-upstream", label: "Public DNS over the internet" }],
};
const LEVEL = { beginner: "Beginner", intermediate: "Intermediate", advanced: "Advanced" } as const;
const field = "rounded-md border border-edge bg-panel-2 px-2 py-1.5 text-xs text-fg";

function Status({ f, long }: { f: SonicFeature; long?: boolean }) {
  return f.simulated ? (
    <span className="flex shrink-0 items-center gap-1 text-green-400" title="It changes what happens to packets, or runs its protocol">
      <CircleCheck size={12} /> {long ? "Simulated" : <span className="sr-only">Simulated</span>}
    </span>
  ) : (
    <span className="flex shrink-0 items-center gap-1 text-amber-400" title="Commands are stored and shown, but nothing acts on them">
      <Settings2 size={12} /> {long ? "Configuration only" : <span className="sr-only">Configuration only</span>}
    </span>
  );
}

export function FeatureLibrary({ onClose }: { onClose(): void }) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<FeatureGroup | "">("");
  const [level, setLevel] = useState("");
  const [picked, setPicked] = useState<string | null>(null); // a feature id, or "roadmap"
  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () => SONIC_FEATURES.filter((f) => (!q || `${f.label} ${f.id} ${f.description} ${f.objective}`.toLowerCase().includes(q)) && (!group || f.group === group) && (!level || f.level === level)),
    [q, group, level],
  );
  const feature = SONIC_FEATURES.find((f) => f.id === picked) ?? (picked === null ? shown[0] : undefined);
  const row = (on: boolean) => `flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs ${on ? "bg-accent-2/15 text-accent-2" : "text-fg hover:bg-panel-3"}`;
  return (
    <Dialog title="Feature labs" onClose={onClose} className="h-[min(680px,92dvh)] max-w-4xl">
      <div className="flex flex-wrap gap-2 border-b border-edge p-3">
        <label className="relative min-w-[10rem] flex-1">
          <Search size={13} className="absolute left-2.5 top-2.5 text-faint" />
          <input autoFocus value={query} onChange={(e) => (setQuery(e.target.value), setPicked(null))} placeholder="Search, for example BGP or storm" aria-label="Search features" className={`w-full !pl-8 ${field}`} />
        </label>
        <select value={group} onChange={(e) => (setGroup(e.target.value as FeatureGroup | ""), setPicked(null))} aria-label="Area" className={field}>
          <option value="">All areas</option>
          {FEATURE_GROUPS.map((g) => (
            <option key={g.group} value={g.group}>
              {g.label}
            </option>
          ))}
        </select>
        <select value={level} onChange={(e) => (setLevel(e.target.value), setPicked(null))} aria-label="Difficulty" className={field}>
          <option value="">Any difficulty</option>
          {Object.entries(LEVEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      <div className="flex min-h-0 flex-1">
        <div className={`w-full shrink-0 overflow-y-auto p-2 md:block md:w-64 md:border-r md:border-edge ${picked ? "hidden" : ""}`}>
          {!shown.length && <p className="p-3 text-xs text-muted">No feature matches.</p>}
          {FEATURE_GROUPS.map((g) => {
            const rows = shown.filter((f) => f.group === g.group);
            return (
              rows.length > 0 && (
                <section key={g.group} className="mb-3">
                  <h3 className="px-2 pb-1 text-[11px] text-muted">{g.label}</h3>
                  {rows.map((f) => (
                    <button key={f.id} data-feature={f.id} onClick={() => setPicked(f.id)} aria-current={feature === f} className={row(feature === f)}>
                      <span className="min-w-0 flex-1 truncate">{f.label}</span>
                      <Status f={f} />
                    </button>
                  ))}
                </section>
              )
            );
          })}
          {!q && !group && !level && (
            <button onClick={() => setPicked("roadmap")} aria-current={picked === "roadmap"} className={`${row(picked === "roadmap")} border border-edge`}>
              <MapIcon size={13} className="text-muted" /> Roadmap: not simulated yet
            </button>
          )}
        </div>
        <div className={`min-w-0 flex-1 overflow-y-auto p-4 md:block ${picked ? "" : "hidden"}`}>
          <button onClick={() => setPicked(null)} className="mb-3 flex items-center gap-1 text-xs text-accent-2 md:hidden">
            <ChevronLeft size={14} /> All features
          </button>
          {picked === "roadmap" ? <Roadmap /> : feature && <Details key={feature.id} f={feature} onClose={onClose} />}
        </div>
      </div>
    </Dialog>
  );
}

function Details({ f, onClose }: { f: SonicFeature; onClose(): void }) {
  const missions = useMemo(() => allMissions().filter((m) => m.labId === f.id), [f.id]);
  const go = async (fn: () => void) => (await openLab(fn)) && onClose();
  const load = (id: string) => go(() => useLabStore.getState().loadFeatureLab(id));
  return (
    <div className="space-y-4 text-xs leading-relaxed">
      <div>
        <h3 className="text-base font-semibold text-fg">{f.label}</h3>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-muted">
          <Status f={f} long /> {LEVEL[f.level]} · {FEATURE_GROUPS.find((g) => g.group === f.group)!.label}
        </p>
      </div>
      <dl className="space-y-3">
        <div>
          <dt className="text-muted">You learn to</dt>
          <dd className="text-sm text-fg">{f.objective}</dd>
        </div>
        <div>
          <dt className="text-muted">What is in it</dt>
          <dd className="text-fg2">{f.description}</dd>
        </div>
        <div>
          <dt className="text-muted">Topology</dt>
          <dd className="text-fg2">{f.topology}</dd>
        </div>
      </dl>
      {!f.simulated && <p className="rounded-md border border-warn/40 px-3 py-2 text-fg2">You can enter and look up the configuration. It does not change how packets are handled.</p>}
      <div className="flex flex-wrap gap-2">
        <button onClick={() => load(f.id)} className="btn-primary flex items-center gap-1.5 text-xs">
          <Play size={13} /> Load lab
        </button>
        {VARIANTS[f.id]?.map((v) => (
          <button key={v.id} onClick={() => load(v.id)} className="btn text-xs">
            {v.label}
          </button>
        ))}
      </div>
      {missions.length > 0 && (
        <div>
          <h4 className="mb-1 text-muted">Guided exercises on this topology</h4>
          {missions.map((m) => (
            <button key={m.id} onClick={() => go(() => useLabStore.getState().startMission(m.id))} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-panel-3" title={m.summary}>
              <GraduationCap size={14} className="shrink-0 text-muted" />
              <span className="flex-1 text-accent-2">{m.title}</span>
              <span className="shrink-0 text-[11px] text-muted">
                {m.kind === "troubleshoot" ? "Find the fault · " : ""}
                {LEVEL[m.level]}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Roadmap() {
  return (
    <div className="space-y-3 text-xs leading-relaxed">
      <h3 className="text-base font-semibold text-fg">Not simulated yet</h3>
      <dl className="divide-y divide-edge">
        {ROADMAP.map((r) => (
          <div key={r.label} className="py-2">
            <dt className="font-medium text-fg">{r.label}</dt>
            <dd className="text-muted">{r.today}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
