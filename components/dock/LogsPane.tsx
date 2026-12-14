"use client";
/** The syslog of the devices, as `show logging` prints it: what the daemons reported. */
import { useMemo, useState } from "react";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { formatSyslog, peekSyslog, SEVERITIES, Severity } from "@/lib/control/syslog";
import { Empty } from "@/components/ui/kit";
import { DeviceSelect, useDeviceFilter } from "./DeviceFilter";

const MAX_ROWS = 400;
const TONE: Partial<Record<Severity, string>> = { EMERG: "text-red-300", ALERT: "text-red-300", CRIT: "text-red-300", ERR: "text-red-300", WARNING: "text-amber-300" };

export function LogsPane() {
  const devices = useLabSlowly((s) => s.network.devices);
  const { device, setDevice } = useDeviceFilter();
  const [level, setLevel] = useState<Severity>("DEBUG");
  const [query, setQuery] = useState("");
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(devices)
      .filter((d) => !device || d.id === device)
      .flatMap((d) => (peekSyslog(d)?.lines ?? []).filter((l) => SEVERITIES.indexOf(l.severity) <= SEVERITIES.indexOf(level)).map((l) => ({ l, text: formatSyslog(d, l), name: d.name })))
      .filter((r) => !q || r.text.toLowerCase().includes(q))
      .sort((a, b) => b.l.atMs - a.l.atMs);
  }, [devices, device, level, query]);
  return (
    <div className="flex h-full flex-col" data-testid="logs">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge px-2 py-1.5 text-[11px]">
        <DeviceSelect value={device} onChange={setDevice} all />
        <select value={level} onChange={(e) => setLevel(e.target.value as Severity)} aria-label="Lowest severity shown" className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-fg">
          <option value="DEBUG">Every severity</option>
          <option value="NOTICE">Notice and worse</option>
          <option value="WARNING">Warning and worse</option>
          <option value="ERR">Errors only</option>
        </select>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search the log" className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-2 py-1 text-fg" />
        <span className="tabular-nums text-muted">{rows.length}</span>
      </div>
      {!rows.length ? (
        <Empty title={query || level !== "DEBUG" ? "Nothing matches" : "The log is empty"}>Switches write a line when a port, a neighbour or a protocol changes its state.</Empty>
      ) : (
        <ol className="min-h-0 flex-1 overflow-auto px-2 py-1 font-mono text-[11px] leading-relaxed" tabIndex={0} aria-label="Log, newest first">
          {rows.slice(0, MAX_ROWS).map((r, i) => (
            <li key={`${r.l.atMs}-${rows.length - i}`} className={`break-all ${TONE[r.l.severity] ?? "text-fg2"}`}>
              {r.text}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
