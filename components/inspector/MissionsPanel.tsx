"use client";
import { Fragment, useState } from "react";
import Link from "next/link";
import { Cpu } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { allMissions, getMission, Mission } from "@/lib/missions";
import { SONIC_FEATURES } from "@/lib/sonic/feature-registry";
import { openLab } from "@/components/shell/open-lab";

/**
 * Lab missions and troubleshooting labs (lib/missions): pick one, work in the
 * terminals, and watch the objectives tick off as the live network changes.
 */
export function MissionsPanel() {
  const mission = useLabStore((s) => s.mission);
  return mission ? <ActiveMission /> : <MissionList />;
}

/** Commands in the texts are between backticks. */
const Text = ({ children }: { children: string }) => (
  <>
    {children.split(/`([^`]+)`/).map((t, i) => (i % 2 ? <code key={i} className="rounded bg-panel-3 px-1 font-mono text-[10.5px] text-fg">{t}</code> : <Fragment key={i}>{t}</Fragment>))}
  </>
);

const labLabel = (labId: string) => SONIC_FEATURES.find((f) => f.id === labId)?.label ?? labId;

function KindBadge({ m }: { m: Mission }) {
  const trouble = m.kind === "troubleshoot";
  return (
    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${trouble ? "bg-amber-500/15 text-amber-300" : "bg-accent-2/15 text-accent-2"}`}>
      {trouble ? "Troubleshoot" : "Mission"}
    </span>
  );
}

function MissionList() {
  const progress = useLabStore((s) => s.missionProgress);
  const start = useLabStore((s) => s.startMission);
  const [filter, setFilter] = useState<"all" | "mission" | "troubleshoot">("all");
  const missions = allMissions().filter((m) => filter === "all" || m.kind === filter);
  const byLab = new Map<string, Mission[]>();
  for (const m of missions) byLab.set(m.labId, [...(byLab.get(m.labId) ?? []), m]);
  const solved = allMissions().filter((m) => progress[m.id]).length;

  return (
    <div className="space-y-3 p-3">
      <Link href="/lab" className="flex items-start gap-2 rounded-md border border-edge bg-panel-2 p-2 text-[11px] leading-snug text-muted hover:border-accent-2">
        <Cpu size={15} className="mt-0.5 shrink-0 text-accent-2" />
        <span>
          <span className="block text-[12px] font-medium text-fg">Inside one switch</span>
          A separate lab: one switch, and what its software, kernel and chip do with a packet.
        </span>
      </Link>
      <div className="flex items-center justify-between">
        <div className="text-[11px] text-muted">
          {solved}/{allMissions().length} solved
        </div>
        <div className="flex overflow-hidden rounded border border-edge text-[11px]">
          {(["all", "mission", "troubleshoot"] as const).map((v) => (
            <button key={v} onClick={() => setFilter(v)} className={`px-2 py-0.5 ${filter === v ? "bg-accent-2/20 text-accent-2" : "text-muted hover:text-fg"}`}>
              {v === "all" ? "All" : v === "mission" ? "Missions" : "Troubleshoot"}
            </button>
          ))}
        </div>
      </div>
      {[...byLab.entries()].map(([labId, ms]) => (
        <div key={labId}>
          <div className="mb-1 text-[11px] font-semibold text-faint">{labLabel(labId)}</div>
          <div className="space-y-1.5">
            {ms.map((m) => (
              <div key={m.id} className="rounded-md border border-edge bg-panel-2 p-2">
                <div className="flex items-center gap-1.5">
                  <KindBadge m={m} />
                  <span className="text-[10px] text-faint">{m.level}</span>
                  {progress[m.id] && <span className="ml-auto text-[11px] text-emerald-400">solved</span>}
                </div>
                <div className="mt-1 text-[12px] font-medium text-fg">{m.title}</div>
                <div className="mt-0.5 text-[11px] leading-snug text-muted">{m.summary}</div>
                <button
                  onClick={() => openLab(() => start(m.id))}
                  className="mt-1.5 rounded border border-edge px-2 py-0.5 text-[11px] text-fg2 hover:border-accent-2 hover:text-accent-2"
                >
                  {progress[m.id] ? "Play again" : "Start"}
                </button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

const Why = ({ m }: { m: Mission }) => (
  <>
    {m.rootCause && (
      <p className="mb-1">
        <b className="font-semibold text-fg">Cause: </b>
        <Text>{m.rootCause}</Text>
      </p>
    )}
    <Text>{m.explanation}</Text>
  </>
);

function ActiveMission() {
  const active = useLabStore((s) => s.mission)!;
  const revealHint = useLabStore((s) => s.revealHint);
  const showSolution = useLabStore((s) => s.showSolution);
  const stop = useLabStore((s) => s.stopMission);
  const m = getMission(active.id);
  if (!m) return null;
  const met = m.objectives.filter((o) => active.done[o.id]).length;
  const mins = active.solvedAtMs ? Math.max(1, Math.round((active.solvedAtMs - active.startedAtMs) / 60000)) : 0;

  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center gap-1.5">
        <KindBadge m={m} />
        <span className="text-[10px] text-faint">{labLabel(m.labId)}</span>
        <button onClick={stop} className="ml-auto rounded border border-edge px-2 py-0.5 text-[11px] text-muted hover:border-danger hover:text-red-300">
          Leave
        </button>
      </div>
      <div className="text-[13px] font-semibold text-fg">{m.title}</div>
      <div className={`rounded-md border p-2 text-[11.5px] leading-relaxed ${m.kind === "troubleshoot" ? "border-amber-500/30 bg-amber-500/5 text-amber-100" : "border-edge bg-panel-2 text-fg2"}`}>
        {m.kind === "troubleshoot" && <div className="mb-1 text-[11px] font-semibold text-amber-300">Ticket</div>}
        <Text>{m.summary}</Text>
      </div>
      {(m.topology || m.expected) && (
        <dl className="space-y-1.5 text-[11.5px] leading-relaxed text-fg2">
          {m.topology && (
            <div>
              <dt className="text-[11px] font-semibold text-faint">Topology</dt>
              <dd className="whitespace-pre-line">
                <Text>{m.topology}</Text>
              </dd>
            </div>
          )}
          {m.expected && (
            <div>
              <dt className="text-[11px] font-semibold text-faint">How it should be</dt>
              <dd className="whitespace-pre-line">
                <Text>{m.expected}</Text>
              </dd>
            </div>
          )}
        </dl>
      )}

      <div>
        <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-faint">
          <span>{m.kind === "troubleshoot" ? "Fixed when" : "Objectives"}</span>
          <span>
            {met}/{m.objectives.length}
          </span>
        </div>
        <div className="space-y-1.5">
          {m.objectives.map((o) => {
            const ok = !!active.done[o.id];
            const shown = active.hints[o.id] ?? 0;
            const hints = o.hints ?? [];
            return (
              <div key={o.id} className="rounded border border-edge bg-panel-2 p-2">
                <div className="flex items-start gap-2 text-[11.5px]">
                  <span className={ok ? "text-emerald-400" : "text-faint"}>{ok ? "✓" : "○"}</span>
                  <span className={ok ? "text-muted line-through decoration-emerald-700" : "text-fg"}>{o.title}</span>
                </div>
                {hints.slice(0, shown).map((h, i) => (
                  <div key={i} className="ml-5 mt-1 text-[11px] leading-snug text-muted">
                    <Text>{h}</Text>
                  </div>
                ))}
                {!ok && shown < hints.length && !active.solvedAtMs && (
                  <button onClick={() => revealHint(o.id)} className="ml-5 mt-1 text-[10.5px] text-accent-2 hover:underline">
                    {shown ? "Another hint" : "Hint"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {(m.diagnostics || m.traceHint) && (
        <details className="rounded-md border border-edge bg-panel-2 p-2 text-[11.5px]">
          <summary className="cursor-pointer text-accent-2">How to find it</summary>
          <ol className="mt-1.5 space-y-2">
            {m.diagnostics?.map((d, i) => (
              <li key={i}>
                <div className="font-mono text-[10.5px] text-fg">
                  <span className="text-muted">
                    {d.device}
                    {d.klish ? " (sonic-cli)" : ""}:
                  </span>{" "}
                  {d.klish ?? d.shell}
                </div>
                <div className="text-[11px] leading-snug text-muted">
                  <Text>{d.look}</Text>
                </div>
              </li>
            ))}
          </ol>
          {m.traceHint && (
            <p className="mt-2 text-[11px] leading-snug text-muted">
              <b className="font-semibold text-fg2">In the packet trace: </b>
              <Text>{m.traceHint}</Text>
            </p>
          )}
        </details>
      )}

      {active.solvedAtMs ? (
        <div className="rounded-md border border-emerald-600/40 bg-emerald-500/5 p-2">
          <div className="text-[12px] font-semibold text-emerald-300">
            {m.kind === "troubleshoot" ? "Fixed" : "Mission complete"} · {mins} min
          </div>
          <div className="mt-1 whitespace-pre-line text-[11.5px] leading-relaxed text-fg2">
            <Why m={m} />
          </div>
        </div>
      ) : null}

      <div>
        {active.solutionShown ? (
          <div className="rounded-md border border-edge bg-panel-2 p-2">
            {!active.solvedAtMs && m.rootCause && (
              <div className="mb-2 whitespace-pre-line text-[11.5px] leading-relaxed text-fg2">
                <Why m={m} />
              </div>
            )}
            <div className="mb-1 text-[11px] font-semibold text-faint">Reference solution</div>
            {m.solution.map((s, i) => (
              <div key={i} className="mb-1.5">
                <div className="text-[11px] font-semibold text-fg2">{s.device}</div>
                <pre className="whitespace-pre-wrap font-mono text-[10.5px] leading-snug text-muted">
                  {[...(s.klish ? ["sonic-cli", ...s.klish] : []), ...(s.shell ?? [])].join("\n")}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <button onClick={showSolution} className="text-[11px] text-faint hover:text-fg2 hover:underline">
            {m.rootCause ? "Stuck? Show the cause and the solution" : "Stuck? Show the reference solution"}
          </button>
        )}
      </div>
    </div>
  );
}
