"use client";
/** Every configuration change made in this lab, live: what was there before, and what is there now. */
import { useMemo, useState } from "react";
import { ask } from "@/components/ui/kit";
import { useLabStore } from "@/lib/store/lab-store";
import type { ConfigChange } from "@/lib/store/config-changes";

const KIND: Record<ConfigChange["kind"], { label: string; cls: string }> = {
  add: { label: "added", cls: "border-emerald-500/60 bg-emerald-500/10 text-emerald-300" },
  mod: { label: "modified", cls: "border-amber-500/60 bg-amber-500/10 text-amber-300" },
  del: { label: "removed", cls: "border-red-500/60 bg-red-500/10 text-red-300" },
  fail: { label: "failed", cls: "border-red-500/60 bg-transparent text-red-300" },
};

/** `onFollow`: show the way of a change through the databases. */
export function ConfigChangesPanel({ onFollow }: { onFollow(c: ConfigChange): void }) {
  const changes = useLabStore((s) => s.configChanges);
  const clear = useLabStore((s) => s.clearConfigChanges);
  const [device, setDevice] = useState("");
  const [kinds, setKinds] = useState<Record<string, boolean>>({ add: true, mod: true, del: true, fail: true });
  const devices = useMemo(() => [...new Set(changes.map((c) => c.deviceName))].sort(), [changes]);
  const rows = useMemo(() => changes.filter((c) => (!device || c.deviceName === device) && kinds[c.kind]).slice().reverse(), [changes, device, kinds]);
  return (
    <div className="flex h-full flex-col" aria-label="Configuration changes">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge px-3 py-1.5 text-[11px]">
        <select value={device} onChange={(e) => setDevice(e.target.value)} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Filter by device">
          <option value="">all devices</option>
          {devices.map((d) => (
            <option key={d}>{d}</option>
          ))}
        </select>
        {(Object.keys(KIND) as ConfigChange["kind"][]).map((k) => (
          <button key={k} onClick={() => setKinds({ ...kinds, [k]: !kinds[k] })} className={`rounded border px-1.5 py-0.5 ${kinds[k] ? KIND[k].cls : "border-edge text-faint line-through"}`}>
            {KIND[k].label}
          </button>
        ))}
        {changes.length > 0 && (
          <button onClick={async () => (await ask({ title: "Clear this list?", body: "The configuration itself is not changed.", actions: [{ id: "yes", label: "Clear the list", tone: "danger" }] })) && clear()} className="ml-auto rounded px-1.5 py-0.5 text-muted hover:text-red-300">
            Clear
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {!rows.length && (
          <div className="rounded border border-dashed border-edge p-4 text-center text-[11px] text-muted">
            {changes.length ? "No changes match the filter." : "No configuration changes yet. Configure a device in the terminal (e.g. ip addr add …, config vlan add …, or sonic-cli) and they appear here as they happen."}
          </div>
        )}
        {rows.map((c) => (
          <div key={c.id} className={`mb-1.5 rounded border-l-2 bg-panel-2/70 px-2 py-1.5 text-[11px] ${KIND[c.kind].cls.split(" ")[0]}`} data-testid="config-change">
            <div className="flex items-center gap-1.5">
              <span className={`rounded border px-1 text-[10px] ${KIND[c.kind].cls}`}>{KIND[c.kind].label}</span>
              <span className="font-semibold text-fg">{c.deviceName}</span>
              <span className={`text-[10px] ${c.status === "ok" ? "text-emerald-400" : "text-red-400"}`} title={c.message}>
                {c.status === "ok" ? "applied" : c.kind === "fail" ? "not applied" : "applied with an error"}
              </span>
              <span className="ml-auto font-mono text-[10px] text-faint">{new Date(c.ts).toLocaleTimeString()}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10.5px] text-fg2" title={c.command}>
              $ {c.command}
            </div>
            {c.key && (
              <div className="mt-0.5 break-all font-mono text-[10.5px] text-fg2">
                {c.db && <span className="text-faint">{c.db} </span>}
                {c.key}
              </div>
            )}
            {c.prev !== undefined && (
              <div className="break-all font-mono text-[10.5px] text-red-300/90">
                <span className="text-faint">prev </span>
                {c.prev}
              </div>
            )}
            {c.next !== undefined && (
              <div className="break-all font-mono text-[10.5px] text-emerald-300/90">
                <span className="text-faint">new  </span>
                {c.next}
              </div>
            )}
            {c.effects && (
              <button onClick={() => onFollow(c)} className="mt-0.5 text-accent-2 hover:underline">
                Follow it to the chip
              </button>
            )}
            {c.kind === "fail" && c.message && <div className="break-all text-[10.5px] text-red-300/90">{c.message}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}
