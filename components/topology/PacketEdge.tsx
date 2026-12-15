"use client";
/** Topology cable: its state, the port at each end, and the animated packet of the current hop. */
import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import { PacketHop } from "@/lib/switch3d/model";
import { PacketOnPath } from "@/components/switch3d/packetPlayer";

/** `ends`: what is plugged in at the source and target side ("Ethernet0", "VLAN 10"). */
export type PacketEdgeData = { hop?: PacketHop; forward?: boolean; ms?: number; animKey?: string; ends?: [EndLabel, EndLabel]; mid?: string; near?: boolean; path?: boolean };
export interface EndLabel {
  port: string;
  vlan?: string;
  /** Neighbouring ports are closer together than their names are long, so every second name sits further out. */
  lane?: number;
}

function End({ x, y, l, near }: { x: number; y: number; l: EndLabel; near?: boolean }) {
  return (
    <div className={`pointer-events-none absolute whitespace-nowrap rounded px-1 text-center font-mono text-[9.5px] leading-tight ${near ? "bg-panel-2 font-semibold text-fg ring-1 ring-accent-2/60" : "bg-canvas/85 text-muted"}`} style={{ transform: `translate(-50%,-50%) translate(${x}px,${y}px)` }}>
      {l.port}
      {l.vlan && <span className="ml-1 text-accent-2">{l.vlan}</span>}
    </div>
  );
}

export const PacketEdge = memo(function PacketEdge(props: EdgeProps<Edge<PacketEdgeData>>) {
  const d = props.data;
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = props;
  // Ports on the same side of devices next to each other: hang the cable below (or above) whatever stands between them.
  const dip = (props.sourcePosition === "top" ? -1 : 1) * Math.min(160, 40 + Math.abs(tx - sx) * 0.16);
  const sag = props.sourcePosition === props.targetPosition && props.sourcePosition !== "left" && Math.abs(ty - sy) < 40;
  const [path, mx, my] = sag ? [`M${sx},${sy} C${sx},${sy + dip} ${tx},${ty + dip} ${tx},${ty}`, (sx + tx) / 2, (sy + ty) / 2 + dip * 0.75] : getBezierPath(props);
  const at = (x: number, y: number, pos: string, l: EndLabel) => (pos === "left" ? { x: x - 30, y: y - 10 } : { x, y: y + (pos === "top" ? -1 : 1) * (18 + (l.lane ?? 0) * 13) });
  return (
    <>
      {/* the cables of the last command's packets, under the cable itself */}
      {d?.path && <path d={path} fill="none" stroke="#22d3ee" strokeWidth={8} strokeLinecap="round" opacity={0.16} pointerEvents="none" />}
      <BaseEdge id={props.id} path={path} style={props.style} interactionWidth={18} />
      {d?.hop && <PacketOnPath hop={d.hop} path={path} forward={!!d.forward} ms={d.ms ?? 650} animKey={d.animKey ?? d.hop.id} />}
      {d?.ends && (
        <EdgeLabelRenderer>
          <End {...at(sx, sy, props.sourcePosition, d.ends[0])} l={d.ends[0]} near={d.near} />
          <End {...at(tx, ty, props.targetPosition, d.ends[1])} l={d.ends[1]} near={d.near} />
          {d.mid && (
            <div className="pointer-events-none absolute rounded border border-edge bg-panel px-1 text-[9.5px] text-muted" style={{ transform: `translate(-50%,-50%) translate(${mx}px,${my}px)` }}>
              {d.mid}
            </div>
          )}
        </EdgeLabelRenderer>
      )}
    </>
  );
});
