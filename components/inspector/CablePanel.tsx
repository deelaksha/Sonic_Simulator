"use client";
/** A cable: what is at each end, whether it works, and what went over it. */
import { Trash2 } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { findInterface } from "@/lib/models/device";
import { fmtBps, portViews, speedLabel } from "@/lib/switch3d/model";
import { Facts, Grid, Title } from "./fields";
import { portState, setPort } from "./PortDetails";

/** Common patch-cable colours. */
const COLORS: [string, string][] = [
  ["#2563eb", "Blue"],
  ["#eab308", "Yellow"],
  ["#dc2626", "Red"],
  ["#16a34a", "Green"],
  ["#f97316", "Orange"],
  ["#9333ea", "Purple"],
  ["#ec4899", "Pink"],
  ["#22d3ee", "Aqua"],
  ["#e5e7eb", "White"],
  ["#64748b", "Grey"],
  ["#18181b", "Black"],
];

export function CablePanel({ id }: { id: string }) {
  const net = useLabStore((s) => s.network);
  const act = useLabStore.getState;
  const c = net.connections.find((x) => x.id === id);
  if (!c) return null;
  const ends = [c.a, c.b].map((e) => ({ d: net.devices[e.deviceId], i: findInterface(net.devices[e.deviceId], e.interfaceId)! }));
  const [a, b] = ends;
  const up = a.i.operState === "up" && b.i.operState === "up";
  const shut = ends.filter((e) => e.i.adminState === "down");
  const rate = ends.map((e) => portViews(e.d, net).find((p) => p.id === e.i.id)?.rate).find(Boolean);
  return (
    <div className="p-3" data-testid="cable-panel">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-fg">
            {a.d.name} to {b.d.name}
          </h2>
          <p className={`text-[11.5px] ${up ? "text-green-400" : shut.length ? "text-red-300" : "text-amber-400"}`}>{up ? "Link is up" : shut.length ? `Link is down: ${shut.map((e) => `${e.d.name} ${e.i.name}`).join(" and ")} is shut down` : "Link is down"}</p>
        </div>
        <button className="btn flex shrink-0 items-center gap-1 !px-2 !py-1 text-[11px] hover:!border-danger" onClick={() => act().disconnect(id)}>
          <Trash2 size={13} /> Remove
        </button>
      </div>
      <Title>Ports</Title>
      <ul className="space-y-1">
        {ends.map(({ d, i }) => (
          <li key={i.id} className="flex items-center gap-2 text-[11.5px]">
            <span className={`h-2 w-2 shrink-0 rounded-full ${portState(i).dot}`} />
            <button className="min-w-0 flex-1 truncate text-left text-accent-2 hover:underline" onClick={() => act().selectInterface(d.id, i.id)}>
              {d.name} {i.name}
            </button>
            <button className="rounded px-1.5 py-0.5 text-muted hover:bg-panel-3 hover:text-fg" onClick={() => setPort(d, i, i.adminState === "down")}>
              {i.adminState === "down" ? "Bring up" : "Shut down"}
            </button>
          </li>
        ))}
      </ul>
      <Title>Link</Title>
      <Facts
        rows={[
          ["Speed", a.i.speed === b.i.speed ? speedLabel(a.i.speed) : `${speedLabel(a.i.speed)} and ${speedLabel(b.i.speed)}`],
          ["Rate now", rate ? `${fmtBps((rate.rxBps ?? 0) + (rate.txBps ?? 0))} in both directions` : ""],
        ]}
      />
      <Title>Traffic</Title>
      <Grid
        head={["direction", "frames", "bytes", "dropped"]}
        empty=""
        rows={[
          [`${a.d.name} to ${b.d.name}`, a.i.statistics.txFrames, a.i.statistics.txBytes, b.i.statistics.rxDropped],
          [`${b.d.name} to ${a.d.name}`, b.i.statistics.txFrames, b.i.statistics.txBytes, a.i.statistics.rxDropped],
        ]}
      />
      <Title>Colour</Title>
      <div className="flex flex-wrap items-center gap-1.5">
        {COLORS.map(([hex, name]) => (
          <button key={hex} title={name} aria-label={name} aria-pressed={c.color === hex} onClick={() => act().setCableColor(id, hex)} className={`h-5 w-5 rounded-full border border-white/30 ${c.color === hex ? "ring-2 ring-accent-2 ring-offset-1 ring-offset-panel" : ""}`} style={{ background: hex }} />
        ))}
        <button onClick={() => act().setCableColor(id, undefined)} aria-pressed={!c.color} className={`rounded px-2 py-0.5 text-[11px] ${c.color ? "text-muted hover:text-fg" : "bg-accent-2/15 text-accent-2"}`}>
          Automatic
        </button>
      </div>
    </div>
  );
}
