"use client";
/** Counters of every port in the lab, or of one device, from the same numbers the terminals and COUNTERS_DB show. */
import { useMemo, useState } from "react";
import { useLabStore } from "@/lib/store/lab-store";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { Device } from "@/lib/models/device";
import { peekCounters } from "@/lib/protocols/counters-daemon";
import { peekDrops } from "@/lib/control/drops";
import { fmtBps } from "@/lib/switch3d/model";
import { Empty } from "@/components/ui/kit";
import { DeviceSelect, useDeviceFilter } from "./DeviceFilter";

const MAX_ROWS = 300;

export function CountersPane() {
  const devices = useLabSlowly((s) => s.network.devices);
  const select = useLabStore((s) => s.selectInterface);
  const { device, setDevice } = useDeviceFilter();
  const [used, setUsed] = useState(true);
  const rows = useMemo(() => {
    const of = (d: Device) => {
      const rates = peekCounters(d)?.ports;
      const drops = peekDrops(d);
      return d.interfaces.filter((i) => !i.logical).map((i) => ({ d, i, rate: rates?.[i.name], why: Object.entries(drops?.[i.name] ?? {}).filter(([, n]) => n) }));
    };
    return Object.values(devices)
      .filter((d) => !device || d.id === device)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      .flatMap(of)
      .filter(({ i, why }) => !used || i.statistics.rxFrames + i.statistics.txFrames + i.statistics.rxDropped + i.statistics.txDropped + why.length > 0);
  }, [devices, device, used]);
  return (
    <div className="flex h-full flex-col" data-testid="counters">
      <div className="flex items-center gap-2 border-b border-edge px-2 py-1.5 text-[11px]">
        <DeviceSelect value={device} onChange={setDevice} all />
        <label className="flex items-center gap-1 text-muted">
          <input type="checkbox" checked={used} onChange={(e) => setUsed(e.target.checked)} /> only ports with packets
        </label>
      </div>
      {!rows.length ? (
        <Empty title="No packets counted yet">Send some traffic, such as a ping.</Empty>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto px-2" tabIndex={0} role="region" aria-label="Counters of the ports">
          <table className="w-full whitespace-nowrap text-left font-mono text-[11px] text-fg2">
            <thead className="sticky top-0 bg-panel font-sans text-muted">
              <tr>
                {["Port", "In", "Out", "Bytes in", "Bytes out", "Rate in", "Rate out", "Dropped"].map((h) => (
                  <th key={h} className="py-1 pr-3 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, MAX_ROWS).map(({ d, i, rate, why }) => {
                const s = i.statistics;
                const dropped = Math.max(s.rxDropped + s.txDropped, why.reduce((n, [, x]) => n + (x ?? 0), 0));
                return (
                  <tr key={d.id + i.id} className="border-t border-edge/60">
                    <td className="py-0.5 pr-3">
                      <button onClick={() => select(d.id, i.id)} className="text-accent-2 hover:underline">
                        {d.name} {i.name}
                      </button>
                    </td>
                    {[s.rxFrames, s.txFrames, s.rxBytes, s.txBytes].map((n, k) => (
                      <td key={k} className="pr-3 tabular-nums">
                        {n}
                      </td>
                    ))}
                    <td className="pr-3">{rate ? fmtBps(rate.rxBps) : "—"}</td>
                    <td className="pr-3">{rate ? fmtBps(rate.txBps) : "—"}</td>
                    <td className={dropped ? "text-danger" : ""}>
                      {dropped}
                      {why.length > 0 && <span className="font-sans"> {why.map(([r, n]) => `${r} ${n}`).join(", ")}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length > MAX_ROWS && <p className="py-1 text-[11px] text-muted">{rows.length - MAX_ROWS} more ports. Choose a device to see them.</p>}
          <p className="py-1.5 text-[11px] text-muted">Rates come from the counter polling of a switch, as in `show interfaces counters`. Other devices have none.</p>
        </div>
      )}
    </div>
  );
}
