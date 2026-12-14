"use client";
import { useState } from "react";
import { Plus } from "lucide-react";
import { DeviceType } from "@/lib/models/device";
import { deviceVisual } from "../topology/deviceIcons";
import { PORT_STATE } from "../topology/DeviceNode";
import { useLabStore } from "@/lib/store/lab-store";

const GROUPS: { label: string; types: DeviceType[] }[] = [
  { label: "Network", types: ["switch", "router"] },
  { label: "Hosts", types: ["pc", "server"] },
  { label: "Services", types: ["dhcp-server", "dns-server", "ntp-server", "internet"] },
];
const SWITCH_SIZES = [2, 4, 8, 16, 24, 48];

function PaletteItem({ type, ports }: { type: DeviceType; ports?: number }) {
  const { Icon, label, accent, about } = deviceVisual(type);
  const add = () => useLabStore.getState().addDevice(type, undefined, ports);
  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("application/device-type", type);
        if (ports) e.dataTransfer.setData("application/device-ports", String(ports));
        e.dataTransfer.effectAllowed = "move";
      }}
      onDoubleClick={add}
      className="group flex cursor-grab items-center gap-2.5 rounded-md border border-edge bg-panel-2 py-1.5 pl-2.5 pr-1 hover:border-accent-2 active:cursor-grabbing"
      data-device={type}
    >
      <Icon size={18} style={{ color: accent }} className="shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-fg">{label}</div>
        <div className="truncate text-[10.5px] text-muted" title={about}>
          {about}
        </div>
      </div>
      <button onClick={add} title={`Add a ${label}`} aria-label={`Add a ${label}`} className="rounded p-1.5 text-muted hover:bg-panel-3 hover:text-accent-2">
        <Plus size={15} />
      </button>
    </div>
  );
}

export function DeviceToolbox() {
  const [switchPorts, setSwitchPorts] = useState(4);
  return (
    <div className="space-y-4 p-3">
      <p className="text-[11px] leading-relaxed text-muted">Drag a device onto the canvas or press +. Then drag from one port dot to another to connect a cable.</p>
      {GROUPS.map((g) => (
        <section key={g.label}>
          <h3 className="mb-1.5 text-[11px] font-medium text-muted">{g.label}</h3>
          <div className="space-y-1.5">
            {g.types.map((t) => (
              <div key={t}>
                <PaletteItem type={t} ports={t === "switch" ? switchPorts : undefined} />
                {t === "switch" && (
                  <div className="mt-1 flex items-center gap-0.5 pl-1 text-[10.5px] text-muted" role="group" aria-label="Number of switch ports">
                    <span className="mr-1">Ports</span>
                    {SWITCH_SIZES.map((s) => (
                      <button key={s} onClick={() => setSwitchPorts(s)} aria-pressed={switchPorts === s} className={`rounded px-1.5 py-0.5 ${switchPorts === s ? "bg-accent-2/20 text-accent-2" : "hover:bg-panel-3 hover:text-fg"}`}>
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
      <section>
        <h3 className="mb-1.5 text-[11px] font-medium text-muted">Port colours</h3>
        <ul className="space-y-1 text-[11px] text-fg2">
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
