"use client";
import { useEffect } from "react";
import { compName } from "@/lib/archsim/catalog";
import { FAULT_BY_ID } from "@/lib/archsim/faults";
import { useArch, useInTrace, useStep } from "@/lib/archsim/store";
import { FLOW_COLOR, FLOW_LABEL } from "./theme";

/** One requestAnimationFrame clock drives every animated view. */
export function PlayerClock() {
  const tick = useArch((s) => s.tick);
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const loop = (t: number) => {
      tick(Math.min(100, t - last));
      last = t;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [tick]);
  return null;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];

export function PlayerBar() {
  const { playing, index, log, speed, play, pause, stepBy, restart, seek, setSpeed, goLive } = useArch();
  const inTrace = useInTrace();
  const btn = "flex h-8 min-w-8 items-center justify-center rounded border border-edge bg-panel-2 px-2 text-sm text-fg2 hover:border-accent-2 hover:text-accent-2 disabled:opacity-40";
  const n = log.length;
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-edge bg-panel px-2 py-1.5">
      <button className={btn} onClick={restart} disabled={!n} title="Restart" aria-label="Restart">
        ⏮
      </button>
      <button className={btn} onClick={() => stepBy(-1)} disabled={!n} title="Previous step" aria-label="Previous step">
        ◀
      </button>
      <button className={`${btn} w-14 font-semibold`} onClick={playing ? pause : play} disabled={!n} title={playing ? "Pause" : "Play"} aria-label={playing ? "Pause" : "Play"}>
        {playing ? "⏸" : "▶"}
      </button>
      <button className={btn} onClick={() => stepBy(1)} disabled={!n} title="Next step" aria-label="Next step">
        ▶|
      </button>
      <label className="ml-1 flex items-center gap-1 text-[11px] text-muted">
        speed
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="rounded border border-edge bg-panel-2 px-1 py-1 text-[11px] text-fg">
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </label>
      <input type="range" min={0} max={Math.max(0, n - 1)} value={Math.min(index, Math.max(0, n - 1))} onChange={(e) => seek(Number(e.target.value))} disabled={!n} className="mx-2 min-w-[120px] flex-1 accent-cyan-400" aria-label="Seek step" />
      <span className="w-24 text-right text-[11px] tabular-nums text-muted">{n ? `step ${index + 1} / ${n}` : "no steps yet"}</span>
      {inTrace ? (
        <button onClick={goLive} className="rounded border border-amber-500/60 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-500" title="Views currently show the state at this step. Return to the live switch.">
          viewing step · back to LIVE
        </button>
      ) : (
        <span className="flex items-center gap-1 px-1 text-[11px] text-emerald-500" title="Tables and counters show the live switch; the animation highlights each step's changes">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> live
        </span>
      )}
    </div>
  );
}

export function StepCard() {
  const step = useStep();
  const select = useArch((s) => s.select);
  const v = useArch((s) => s.vendor);
  if (!step)
    return (
      <div className="p-3 text-xs text-muted">
        Pick a <b className="text-fg">scenario</b>, type a command in the <b className="text-fg">simulated terminal</b>, or send a packet from the <b className="text-fg">packet generator</b>. Each one produces a sequence of steps that animate here.
      </div>
    );
  const f = step.fault ? FAULT_BY_ID[step.fault] : undefined;
  const c = FLOW_COLOR[step.kind];
  return (
    <div className="space-y-2 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-black" style={{ background: c }}>
          {FLOW_LABEL[step.kind]}
        </span>
        <span className="truncate text-[11px] text-muted">{step.group}</span>
      </div>
      <div className="text-sm font-semibold text-fg">{step.title}</div>
      {step.detail && <p className="whitespace-pre-line leading-relaxed text-fg2">{step.detail}</p>}
      <div className="flex flex-wrap gap-1">
        {[...new Set(step.nodes)].map((n) => (
          <button key={n} onClick={() => select(n)} className="rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-[10px] text-muted hover:border-accent-2 hover:text-accent-2">
            {compName(n, v)}
          </button>
        ))}
      </div>
      {step.code && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-edge bg-sunken p-2 text-[11px] text-code">{step.code}</pre>}
      {step.diffs.length > 0 && (
        <div className="text-[11px] text-muted">
          Changed:{" "}
          {Object.entries(step.diffs.reduce<Record<string, number>>((a, d) => ({ ...a, [d.db]: (a[d.db] ?? 0) + 1 }), {})).map(([db, k]) => (
            <span key={db} className="mr-1.5 rounded bg-emerald-500/10 px-1 text-emerald-300">
              {db} ×{k}
            </span>
          ))}
        </div>
      )}
      {f && (
        <div className="space-y-1.5 rounded border border-red-500/60 bg-red-500/10 p-2">
          <div className="font-semibold text-red-300">⚠ Injected fault fired: {f.name}</div>
          <div>
            Responsible component:{" "}
            <button onClick={() => select(f.component)} className="text-red-200 underline">
              {compName(f.component, v)}
            </button>
          </div>
          <div className="text-[#fecaca]">
            <b>Symptom:</b> {f.symptom}
          </div>
          <div className="text-[#fecaca]">
            <b>Root cause:</b> {f.rootCause}
          </div>
          <div>
            <b className="text-red-200">Debug with:</b>
            <ul className="mt-0.5 space-y-0.5">
              {f.debug.map((d) => (
                <li key={d}>
                  <code className="text-code">{d}</code>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
