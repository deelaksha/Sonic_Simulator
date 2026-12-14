"use client";
/** The one terminal workspace: a tab per device, used by every view. Selecting a device shows its tab; with nothing selected the last one stays. */
import { useEffect, useMemo, useState } from "react";
import { Circle, Maximize2, Minimize2, Plus, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { IconButton, useEscape } from "@/components/ui/kit";
import { Terminal } from "./Terminal";

export function TerminalTabs({ right }: { right?: React.ReactNode }) {
  const devices = useLabStore((s) => s.network.devices);
  const selected = useLabStore((s) => s.selectedDeviceId);
  const select = useLabStore((s) => s.selectDevice);
  const captures = useLabStore((s) => s.liveCaptures);
  const sessionId = useLabStore((s) => s.currentSessionId);
  const asked = useLabStore((s) => s.terminalFocusNonce); // "open the terminal" on the selected device
  const [open, setOpen] = useState<string[]>([]);
  const [active, setActive] = useState<string>();
  const [full, setFull] = useState(false);
  useEscape(() => setFull(false), full);
  const hasTerminal = (id?: string): id is string => !!id && !!devices[id] && devices[id].type !== "internet";

  useEffect(() => setOpen([]), [sessionId]);
  useEffect(() => {
    if (!hasTerminal(selected)) return;
    setOpen((o) => (o.includes(selected) ? o : [...o, selected]));
    setActive(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, sessionId, asked]);

  const tabs = open.filter(hasTerminal);
  const shown = active && tabs.includes(active) ? active : tabs[tabs.length - 1]; // its device may have been deleted
  const rest = useMemo(() => Object.values(devices).filter((d) => d.type !== "internet" && !open.includes(d.id)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [devices, open]);
  const go = (id: string) => {
    setOpen((o) => (o.includes(id) ? o : [...o, id]));
    setActive(id);
    select(id);
  };
  const close = (id: string) => {
    const at = tabs.indexOf(id);
    setOpen(tabs.filter((x) => x !== id));
    if (id === shown) setActive(tabs[at + 1] ?? tabs[at - 1]);
  };
  return (
    <div className={full ? "fixed inset-0 z-[70] flex flex-col bg-panel" : "flex h-full min-h-0 flex-col"}>
      <div className="flex h-9 shrink-0 items-stretch border-b border-edge bg-panel">
        <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
          {tabs.map((id) => (
            <div key={id} className={`flex shrink-0 items-center border-b-2 pl-3 pr-1 text-xs ${id === shown ? "border-accent-2 text-fg" : "border-transparent text-muted hover:text-fg"}`}>
              <button role="tab" aria-selected={id === shown} onClick={() => go(id)} className="flex items-center gap-1.5 py-1 font-medium">
                {captures[id] && <Circle size={7} className="fill-current text-danger" aria-label="capturing" />}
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
            <select value="" onChange={(e) => e.target.value && go(e.target.value)} aria-label="Open another terminal" className="absolute inset-0 w-full cursor-pointer opacity-0">
              <option value="">Open a terminal…</option>
              {rest.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5 pr-1">
          <IconButton label={full ? "Leave the full-screen terminal (Esc)" : "Full-screen terminal"} onClick={() => setFull(!full)} className="!h-7">
            {full ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          {!full && right}
        </div>
      </div>
      <div className="min-h-0 flex-1 bg-sunken" data-theme="dark">
        <Terminal deviceId={shown} />
      </div>
    </div>
  );
}
