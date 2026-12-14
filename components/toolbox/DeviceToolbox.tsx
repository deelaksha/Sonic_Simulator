"use client";
import { Plus } from "lucide-react";
import { DeviceType } from "@/lib/models/device";
import { deviceVisual } from "../topology/deviceIcons";
import { PORT_STATE } from "../topology/DeviceNode";

const GROUPS: { label: string; types: DeviceType[] }[] = [
  { label: "Network", types: ["switch", "router", "internet"] },
  { label: "Hosts", types: ["pc", "server"] },
  { label: "Servers for a service", types: ["dhcp-server", "dns-server", "ntp-server"] },
];

/** Drag a device onto the canvas, or press it to place it. */
export function DeviceToolbox({ onAdd }: { onAdd(type: DeviceType): void }) {
  return (
    <div className="space-y-4 p-3">
      {GROUPS.map((g) => (
        <section key={g.label}>
          <h3 className="mb-1 text-[11px] text-muted">{g.label}</h3>
          {g.types.map((type) => {
            const { Icon, label, accent, about } = deviceVisual(type);
            return (
              <button
                key={type}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData("application/device-type", type);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onClick={() => onAdd(type)}
                title={`${about}. Drag it onto the canvas, or click to add it.`}
                aria-label={`Add a ${label}`}
                data-device={type}
                className="group flex w-full cursor-grab items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs text-fg hover:bg-panel-3 active:cursor-grabbing"
              >
                <Icon size={17} style={{ color: accent }} className="shrink-0" aria-hidden />
                <span className="flex-1">{label}</span>
                <Plus size={14} className="text-faint group-hover:text-accent-2" />
              </button>
            );
          })}
        </section>
      ))}
      <section>
        <h3 className="mb-1.5 text-[11px] text-muted">Port colours</h3>
        <ul className="space-y-1 px-2 text-[11px] text-fg2">
          {Object.values(PORT_STATE).map((p) => (
            <li key={p.label} className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full" style={{ background: p.color }} /> {p.label}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
