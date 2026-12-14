"use client";
import { memo, useEffect } from "react";
import { Handle, NodeToolbar, Position, NodeProps, useUpdateNodeInternals } from "@xyflow/react";
import { Cpu, TerminalSquare, Trash2 } from "lucide-react";
import { Device, DeviceType } from "@/lib/models/device";
import { chassisKind } from "@/lib/switch3d/model";
import { useLabStore } from "@/lib/store/lab-store";
import { IconButton } from "@/components/ui/kit";
import { nodeWidth } from "@/lib/topology/node-size";
import { deviceVisual } from "./deviceIcons";

/** Only what the node draws, so a node re-renders when that changes and not on every counter or timer. */
export interface DeviceNodeData {
  name: string;
  type: DeviceType;
  ip?: string;
  down: boolean;
  width: number;
  mgmt?: PortDot;
  ports: PortDot[];
  [key: string]: unknown;
}
export interface PortDot {
  id: string;
  name: string;
  state: "active" | "down" | "admin-down" | "free";
  /** Drawn on the top edge, because the device it is cabled to is higher up. */
  top?: boolean;
}

export const PORT_STATE = {
  active: { color: "#22c55e", label: "link up" },
  down: { color: "#f59e0b", label: "cabled, link down" },
  "admin-down": { color: "#ef4444", label: "shut down (admin down)" },
  free: { color: "#64748b", label: "free port" },
} as const;

export function nodeData(d: Device, devices: Record<string, Device>): DeviceNodeData {
  const dot = (i: Device["interfaces"][number]): PortDot => ({
    id: i.id,
    name: i.name,
    top: !!i.connectedTo && (devices[i.connectedTo.deviceId]?.ui.y ?? 0) < d.ui.y - 60,
    state: i.adminState === "down" ? "admin-down" : !i.connectedTo ? "free" : i.operState === "up" ? "active" : "down",
  });
  const ip = d.interfaces.find((i) => i.ipv4.length)?.ipv4[0];
  const mgmt = d.interfaces.find((i) => i.management);
  return {
    name: d.name,
    type: d.type,
    ip: ip && `${ip.address}/${ip.prefix}`,
    down: d.state === "down",
    width: nodeWidth(d),
    mgmt: mgmt && dot(mgmt),
    // Logical interfaces (SVI / Loopback / PortChannel) take no cable; the management port sits on the left.
    ports: d.interfaces.filter((i) => !i.management && !i.logical).map(dot),
  };
}

export const DeviceNode = memo(function DeviceNode({ id, data, selected }: NodeProps) {
  const d = data as DeviceNodeData;
  const { Icon, label, accent } = deviceVisual(d.type);
  const sides = d.ports.map((p) => (p.top ? 1 : 0)).join("");
  const remeasure = useUpdateNodeInternals();
  useEffect(() => remeasure(id), [id, sides, remeasure]); // the cables must follow a port that changed side
  return (
    <div
      className={`rounded-lg border bg-panel-2 px-3 pb-3 pt-2.5 text-center shadow-md transition-[border-color,box-shadow] ${d.down ? "opacity-50" : ""}`}
      style={{ width: d.width, borderColor: selected ? accent : "rgb(var(--edge))", boxShadow: selected ? `0 0 0 2px ${accent}55` : undefined }}
    >
      {/* shown for a single selected device (React Flow hides it while several are selected), away from the cables */}
      <NodeToolbar position={sides.includes("1") ? Position.Bottom : Position.Top} offset={14} className="flex gap-0.5 rounded-md border border-edge bg-panel p-0.5 shadow-lg">
        {d.type !== "internet" && (
          <IconButton label={`Type in the terminal of ${d.name}`} onClick={() => useLabStore.getState().openTerminal()} className="!h-7">
            <TerminalSquare size={14} />
          </IconButton>
        )}
        {chassisKind(d.type) && (
          <IconButton label={`Look at the hardware of ${d.name}`} onClick={() => useLabStore.getState().openDeviceView(id)} className="!h-7">
            <Cpu size={14} />
          </IconButton>
        )}
        <IconButton label={`Delete ${d.name}`} onClick={() => useLabStore.getState().removeDevice(id)} className="!h-7 hover:!text-danger">
          <Trash2 size={14} />
        </IconButton>
      </NodeToolbar>
      <div className="flex items-center justify-center gap-1.5">
        <Icon size={18} style={{ color: accent }} aria-hidden />
        <span className="truncate text-[13px] font-semibold text-fg" title={d.name}>
          {d.name}
        </span>
      </div>
      <div className="mt-0.5 truncate text-[10.5px] text-muted">{d.ip ? <span className="font-mono">{d.ip}</span> : label}</div>

      {d.mgmt && <Handle id={d.mgmt.id} type="source" position={Position.Left} title={`${d.mgmt.name} (management) — ${PORT_STATE[d.mgmt.state].label}`} style={{ background: d.mgmt.state === "active" ? "#38bdf8" : PORT_STATE[d.mgmt.state].color, borderRadius: 2 }} />}
      {d.ports.map((p, i) => (
        <Handle
          key={p.id}
          id={p.id}
          type="source"
          position={p.top ? Position.Top : Position.Bottom}
          title={`${p.name} — ${PORT_STATE[p.state].label}${p.state === "free" ? ", drag to another port to connect a cable" : ""}`}
          style={{ left: `${((i + 1) / (d.ports.length + 1)) * 100}%`, background: PORT_STATE[p.state].color }}
        />
      ))}
    </div>
  );
});
