"use client";
/**
 * The one terminal workspace: a tab per terminal, used by every view, and up to four of them side by side.
 * Selecting a device shows its tab; with nothing selected the last one stays. A device can have several terminals.
 */
import { useEffect, useMemo, useState } from "react";
import { Circle, Columns2, Maximize2, Minimize2, Plus, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { useDeviceNames } from "@/lib/store/use-device-names";
import { deviceOfTerminal, terminalId, terminalNumber } from "@/lib/store/terminal-id";
import { IconButton, useEscape } from "@/components/ui/kit";
import { Terminal } from "./Terminal";

const MAX_PANES = 4;
/** `panes`: the terminals on the screen; `active`: the one that has the keyboard. */
interface Open {
  tabs: string[];
  panes: string[];
  active?: string;
}
const NONE: Open = { tabs: [], panes: [] };
const key = (session?: string | null) => `lab-terminals:${session}`;
function stored(session?: string | null): Open {
  try {
    return { ...NONE, ...JSON.parse(sessionStorage.getItem(key(session)) ?? "{}") };
  } catch {
    return NONE;
  }
}

export function TerminalTabs({ right }: { right?: React.ReactNode }) {
  const devices = useDeviceNames();
  const selected = useLabStore((s) => s.selectedDeviceId);
  const select = useLabStore((s) => s.selectDevice);
  const captures = useLabStore((s) => s.liveCaptures);
  const sessionId = useLabStore((s) => s.currentSessionId);
  const asked = useLabStore((s) => s.terminalFocusNonce); // "open the terminal" on the selected device
  const [open, setOpen] = useState<Open>(NONE);
  const [full, setFull] = useState(false);
  useEscape(() => setFull(false), full);
  const exists = (id?: string): id is string => !!id && !!devices[deviceOfTerminal(id)] && devices[deviceOfTerminal(id)].type !== "internet";

  /** Show a terminal: where it already is, else in place of the active one. */
  const show = (o: Open, id: string): Open => ({
    tabs: o.tabs.includes(id) ? o.tabs : [...o.tabs, id],
    panes: o.panes.includes(id) ? o.panes : o.panes.includes(o.active ?? "") ? o.panes.map((p) => (p === o.active ? id : p)) : [id],
    active: id,
  });
  useEffect(() => setOpen(stored(sessionId)), [sessionId]); // a reload keeps them
  useEffect(() => {
    if (!exists(selected)) return;
    // A second terminal of the selected device that is in use stays.
    setOpen((o) => (o.active && deviceOfTerminal(o.active) === selected ? o : show(o, selected)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, sessionId, asked]);
  useEffect(() => {
    if (open === NONE) return;
    try {
      sessionStorage.setItem(key(sessionId), JSON.stringify(open));
    } catch {}
  }, [open, sessionId]);

  // A device may have been deleted.
  const tabs = open.tabs.filter(exists);
  const kept = open.panes.filter((p) => tabs.includes(p));
  const panes = kept.length ? kept : tabs.slice(-1);
  const active = open.active && panes.includes(open.active) ? open.active : panes[0];
  const now: Open = { tabs, panes, active };

  const next = (device: string) => {
    for (let n = 1; ; n++) if (!tabs.includes(terminalId(device, n))) return terminalId(device, n);
  };
  const rest = useMemo(() => Object.values(devices).filter((d) => d.type !== "internet").sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })), [devices]);
  const name = (id: string) => `${devices[deviceOfTerminal(id)].name}${terminalNumber(id) > 1 ? ` (${terminalNumber(id)})` : ""}`;
  const go = (id: string) => {
    setOpen(show(now, id));
    select(deviceOfTerminal(id));
  };
  const close = (id: string) => {
    const at = tabs.indexOf(id);
    const left = tabs.filter((x) => x !== id);
    const instead = left.filter((x) => !panes.includes(x));
    const panesLeft = panes.length > 1 || !instead.length ? panes.filter((x) => x !== id) : panes.map((x) => (x === id ? (tabs[at + 1] ?? tabs[at - 1]) : x));
    setOpen({ tabs: left, panes: panesLeft, active: active === id ? panesLeft[0] : active });
  };
  const split = () => {
    const other = tabs.find((t) => !panes.includes(t)) ?? (active && next(deviceOfTerminal(active)));
    if (other) setOpen({ tabs: tabs.includes(other) ? tabs : [...tabs, other], panes: [...panes, other], active: other });
  };
  return (
    <div className={full ? "fixed inset-0 z-[70] flex flex-col bg-panel" : "flex h-full min-h-0 flex-col"}>
      <div className="flex h-9 shrink-0 items-stretch border-b border-edge bg-panel">
        <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
          {tabs.map((id) => (
            <button
              key={id}
              role="tab"
              aria-selected={id === active}
              aria-keyshortcuts="Delete"
              title={`${name(id)} (Delete closes it)`}
              onClick={() => go(id)}
              onAuxClick={(e) => e.button === 1 && close(id)}
              onKeyDown={(e) => e.key === "Delete" && close(id)}
              className={`flex shrink-0 items-center gap-1.5 border-b-2 pl-3 pr-1 text-xs font-medium ${id === active ? "border-accent-2 text-fg" : panes.includes(id) ? "border-edge text-fg2" : "border-transparent text-muted hover:text-fg"}`}
            >
              {captures[id] && <Circle size={7} className="fill-current text-danger" aria-label="capturing" />}
              {name(id)}
              <span data-close={name(id)} onClick={(e) => (e.stopPropagation(), close(id))} className="rounded p-0.5 text-faint hover:bg-panel-3 hover:text-fg" aria-hidden>
                <X size={11} />
              </span>
            </button>
          ))}
        </div>
        {rest.length > 0 && (
          <label className="relative flex shrink-0 items-center px-2 text-muted hover:text-fg" title="Open another terminal">
            <Plus size={14} />
            <select value="" onChange={(e) => e.target.value && go(e.target.value)} aria-label="Open another terminal" className="absolute inset-0 w-full cursor-pointer opacity-0">
              <option value="">Open a terminal…</option>
              {rest.map((d) => (
                <option key={d.id} value={next(d.id)}>
                  {name(next(d.id))}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5 pr-1">
          <IconButton label="Split: one more terminal next to this one" onClick={split} disabled={!active || panes.length >= MAX_PANES} className="!h-7">
            <Columns2 size={13} />
          </IconButton>
          <IconButton label={full ? "Leave the full-screen terminal (Esc)" : "Full-screen terminal"} onClick={() => setFull(!full)} className="!h-7">
            {full ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          {!full && right}
        </div>
      </div>
      <div className={`grid min-h-0 flex-1 auto-rows-fr gap-px bg-edge ${panes.length > 1 ? "grid-cols-1 sm:grid-cols-2" : ""}`}>
        {!panes.length && (
          <div className="bg-sunken" data-theme="dark">
            <Terminal />
          </div>
        )}
        {panes.map((id) => (
          <section key={id} aria-label={name(id)} onFocusCapture={() => id !== active && setOpen({ ...now, active: id })} className="flex min-h-0 min-w-0 flex-col bg-sunken" data-theme="dark" data-terminal={name(id)}>
            {panes.length > 1 && (
              <div className={`flex h-6 shrink-0 items-center justify-between border-b border-edge pl-3 pr-1 text-[11px] ${id === active ? "text-accent-2" : "text-muted"}`}>
                {name(id)}
                <IconButton label={`Hide ${name(id)}: its tab stays open`} onClick={() => setOpen({ tabs, panes: panes.filter((p) => p !== id), active: id === active ? panes.find((p) => p !== id) : active })} className="!h-5 !min-w-5 !px-0.5">
                  <X size={11} />
                </IconButton>
              </div>
            )}
            <div className="min-h-0 flex-1">
              <Terminal id={id} active={id === active} />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
