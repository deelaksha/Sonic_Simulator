"use client";
/** Traffic: generate it, and monitor it with sFlow. */
import { useState } from "react";
import { SflowPanel } from "@/components/inspector/SflowPanel";
import { TrafficPanel } from "@/components/inspector/TrafficPanel";

export function TrafficTab() {
  const [view, setView] = useState<"generate" | "sflow">("generate");
  return (
    <div className="flex h-full flex-col">
      <div className="flex gap-1 border-b border-edge px-2 py-1.5 text-[11px]" role="group" aria-label="Traffic">
        {(["generate", "sflow"] as const).map((v) => (
          <button key={v} onClick={() => setView(v)} aria-pressed={view === v} className={`rounded px-2 py-1 ${view === v ? "bg-accent-2/15 text-accent-2" : "text-muted hover:text-fg"}`}>
            {v === "generate" ? "Generator" : "sFlow monitoring"}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{view === "generate" ? <TrafficPanel /> : <SflowPanel />}</div>
    </div>
  );
}
