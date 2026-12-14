"use client";
/** Small parts shared by the inspector views. */
import { useEffect, useState } from "react";

export const Title = ({ children }: { children: React.ReactNode }) => <h3 className="mb-1 mt-4 text-xs font-semibold text-fg first:mt-0">{children}</h3>;

/** Label and value lines. Empty values are left out. */
export function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="text-[11.5px]">
      {rows
        .filter(([, v]) => v !== undefined && v !== "" && v !== null)
        .map(([k, v]) => (
          <div key={k} className="flex gap-3 py-0.5">
            <dt className="w-24 shrink-0 text-muted">{k}</dt>
            <dd className="min-w-0 break-words text-fg">{v}</dd>
          </div>
        ))}
    </dl>
  );
}

export function Grid({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty: string }) {
  if (!rows.length) return <p className="text-[11.5px] text-muted">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full font-mono text-[11px] text-fg2">
        <thead>
          <tr className="text-left font-sans text-muted">
            {head.map((h) => (
              <th key={h} className="pb-0.5 pr-3 font-normal last:pr-0">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-edge/60">
              {r.map((c, j) => (
                <td key={j} className="whitespace-nowrap py-0.5 pr-3 last:pr-0">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A value that is applied with Enter or the button, so a half-typed address never reaches the network. */
export function EditField({ label, value, placeholder, apply }: { label: string; value: string; placeholder?: string; apply(v: string): string | null | undefined }) {
  const [text, setText] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => (setText(value), setError(null)), [value]);
  return (
    <form
      className="py-0.5 text-[11.5px]"
      onSubmit={(e) => {
        e.preventDefault();
        setError(apply(text.trim()) ?? null);
      }}
    >
      <label className="flex items-center gap-3">
        <span className="w-24 shrink-0 text-muted">{label}</span>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-invalid={!!error} className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-2 py-1 font-mono text-[11.5px] text-fg" />
        {text.trim() !== value && <button className="rounded border border-accent/60 bg-accent/15 px-2 py-1 text-accent-2">Apply</button>}
      </label>
      {error && (
        <p role="alert" className="pl-[6.75rem] pt-0.5 text-red-300">
          {error}
        </p>
      )}
    </form>
  );
}
