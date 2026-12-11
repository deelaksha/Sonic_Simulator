"use client";
/** Small shared building blocks so every page looks and behaves the same. */
import { ReactNode } from "react";
import { useArch } from "@/lib/archsim/store";

export function Section({ title, actions, children, className = "" }: { title: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-lg border border-edge bg-panel ${className}`}>
      <div className="flex items-center gap-2 border-b border-edge px-3 py-1.5">
        <h2 className="panel-title">{title}</h2>
        <div className="ml-auto flex items-center gap-1.5">{actions}</div>
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint, tone = "fg" }: { label: string; value: ReactNode; hint?: string; tone?: "fg" | "ok" | "warn" | "bad" }) {
  const c = { fg: "text-fg", ok: "text-emerald-500", warn: "text-amber-500", bad: "text-red-400" }[tone];
  return (
    <div className="rounded-lg border border-edge bg-panel p-3" title={hint}>
      <div className="text-[10px] uppercase tracking-wider text-faint">{label}</div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums ${c}`}>{value}</div>
      {hint && <div className="truncate text-[10px] text-muted">{hint}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded border border-dashed border-edge p-4 text-center text-xs text-muted">{children}</div>;
}

export function Page({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`space-y-3 p-3 ${className}`}>{children}</div>;
}

/** Generic key → fields table used for live DB / hardware rows. */
export function KvTable({ rows, empty = "(no entries)", onRow }: { rows: [string, Record<string, string>][]; empty?: string; onRow?(key: string): void }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  const cols = [...new Set(rows.flatMap(([, r]) => Object.keys(r)))].slice(0, 8);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[11px]">
        <thead>
          <tr className="border-b border-edge text-left text-faint">
            <th className="px-1.5 py-1 font-medium">key</th>
            {cols.map((c) => (
              <th key={c} className="px-1.5 py-1 font-medium">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([k, r]) => (
            <tr key={k} className={`border-b border-edge/40 ${onRow ? "cursor-pointer hover:bg-panel-3" : ""}`} onClick={onRow ? () => onRow(k) : undefined}>
              <td className="whitespace-nowrap px-1.5 py-0.5 text-fg">{k}</td>
              {cols.map((c) => (
                <td key={c} className="max-w-[220px] truncate px-1.5 py-0.5 text-fg2" title={r[c]}>
                  {r[c] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Run a sequence of CLI lines on the session's shared console (WebSocket preserves order). */
export function useRunLines() {
  const runCli = useArch((s) => s.runCli);
  return (lines: string[]) => lines.forEach((l) => runCli(l));
}

export function CliButton({ lines, label, title }: { lines: string[]; label: string; title?: string }) {
  const run = useRunLines();
  return (
    <button className="btn text-[11px]" title={title ?? lines.join("\n")} onClick={() => run(lines)}>
      {label}
    </button>
  );
}
