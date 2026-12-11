import type { CompKind } from "@/lib/archsim/catalog";
import type { FlowKind } from "@/lib/archsim/types";

/** Spec: distinct colours for control-plane, data-plane, DB updates, CPU-bound packets and errors. */
export const FLOW_COLOR: Record<FlowKind, string> = {
  control: "#a78bfa",
  data: "#22d3ee",
  db: "#34d399",
  cpu: "#f59e0b",
  error: "#ef4444",
};

export const FLOW_LABEL: Record<FlowKind, string> = {
  control: "Control plane",
  data: "Data-plane packet",
  db: "Database update",
  cpu: "CPU-bound / CPU path",
  error: "Error · drop · fault",
};

export const KIND_STYLE: Record<CompKind, { fill: string; stroke: string; text: string; label: string }> = {
  hw: { fill: "#1b2230", stroke: "#64748b", text: "#e2e8f0", label: "Physical hardware" },
  fw: { fill: "#3a2a10", stroke: "#d97706", text: "#fde68a", label: "Firmware / boot" },
  sw: { fill: "#132447", stroke: "#3b82f6", text: "#dbeafe", label: "Software (on CPU)" },
  db: { fill: "#0c3326", stroke: "#10b981", text: "#d1fae5", label: "Redis database" },
};

export const DIFF_STYLE = {
  add: "bg-emerald-500/15 border-l-2 border-emerald-400",
  mod: "bg-amber-500/15 border-l-2 border-amber-400",
  del: "bg-red-500/10 border-l-2 border-red-500 line-through opacity-70",
} as const;
