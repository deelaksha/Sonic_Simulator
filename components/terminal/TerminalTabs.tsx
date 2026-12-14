"use client";
/** Terminals of several devices as tabs. The open tab is the selected device, in every view. */
import { useEffect, useMemo, useState } from "react";
import { Circle, Plus, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Terminal } from "./Terminal";

export function TerminalTabs({ right }: { right?: React.ReactNode }) {
  const devices = useLabStore((s) => s.network.devices);
  const selected = useLabStore((s) => s.selectedDeviceId);
  const select = useLabStore((s) => s.selectDevice);
  const captures = useLabStore((s) => s.liveCaptures);
  const sessionId = useLabStore((s) => s.currentSessionId);
  const [open, setOpen] = useState<string[]>([]);
  const hasTerminal = (id?: string) => !!id && !!devices[id] && devices[id].type !== "internet";

  useEffect(() => setOpen([]), [sessionId]);
  useEffect(() => {
    if (selected && hasTerminal(selected)) setOpen((o) => (o.includes(selected) ? o : [...o, selected]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, sessionId]);

  const tabs = open.filter(hasTerminal);
  const rest = useMemo(() => Object.values(devices).filter((d) => d.type !== "internet" && !open.includes(d.id)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [devices, open]);
  const close = (id: string) => {
    const next = tabs.filter((x) => x !== id);
    setOpen(next);
    if (id === selected) select(next[Math.max(0, tabs.indexOf(id) - 1)]);
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-stretch border-b border-edge bg-panel">
        <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
          {tabs.map((id) => (
            <div key={id} className={`group flex shrink-0 items-center border-b-2 pl-3 pr-1 text-xs ${id === selected ? "border-accent-2 text-fg" : "border-transparent text-muted hover:text-fg"}`}>
              <button role="tab" aria-selected={id === selected} onClick={() => select(id)} className="flex items-center gap-1.5 py-1 font-medium">
                {captures[id] && <Circle size={7} className="animate-pulse fill-current text-danger" aria-label="capturing" />}
                {devices[id].name}
              </button>
              <button onClick={() => close(id)} aria-label={`Close the terminal of ${devices[id].name}`} className="ml-1 rounded p-0.5 text-faint hover:bg-panel-3 hover:text-fg">
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
        {rest.length > 0 && (
          <label className="relative flex shrink-0 items-center px-2 text-muted hover:text-fg" title="Open another terminal">
            <Plus size={14} />
            <select value="" onChange={(e) => e.target.value && select(e.target.value)} aria-label="Open another terminal" className="absolute inset-0 cursor-pointer opacity-0">
              <option value="">Open a terminal…</option>
              {rest.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {right && <div className="ml-auto flex shrink-0 items-center gap-1 px-2">{right}</div>}
      </div>
      <div className="min-h-0 flex-1" data-theme="dark">
        <Terminal />
      </div>
    </div>
  );
}
