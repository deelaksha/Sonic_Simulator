"use client";
/** Topology cable: its state, the port at each end, and the animated packet of the current hop. */
import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import { PacketHop } from "@/lib/switch3d/model";
import { PacketOnPath } from "@/components/switch3d/packetPlayer";

/** `ends`: what is plugged in at the source and target side ("Ethernet0", "VLAN 10"). */
export type PacketEdgeData = { hop?: PacketHop; forward?: boolean; ms?: number; animKey?: string; ends?: [EndLabel, EndLabel]; mid?: string };
export interface EndLabel {
  port: string;
  vlan?: string;
  /** Neighbouring ports are closer together than their names are long, so every second name sits further out. */
  lane?: number;
}

function End({ x, y, l }: { x: number; y: number; l: EndLabel }) {
  return (
    <div className="pointer-events-none absolute whitespace-nowrap rounded bg-canvas/85 px-1 text-center font-mono text-[9.5px] leading-tight text-muted" style={{ transform: `translate(-50%,-50%) translate(${x}px,${y}px)` }}>
      {l.port}
      {l.vlan && <span className="ml-1 text-accent-2">{l.vlan}</span>}
    </div>
  );
}

export const PacketEdge = memo(function PacketEdge(props: EdgeProps<Edge<PacketEdgeData>>) {
  const [path, mx, my] = getBezierPath(props);
  const d = props.data;
  const { sourceX: sx, sourceY: sy, targetX: tx, targetY: ty } = props;
  const at = (x: number, y: number, pos: string, l: EndLabel) => (pos === "left" ? { x: x - 30, y: y - 10 } : { x, y: y + (pos === "top" ? -1 : 1) * (18 + (l.lane ?? 0) * 13) });
  return (
    <>
      <BaseEdge id={props.id} path={path} style={props.style} interactionWidth={18} />
      {d?.hop && <PacketOnPath hop={d.hop} path={path} forward={!!d.forward} ms={d.ms ?? 650} animKey={d.animKey ?? d.hop.id} />}
      {d?.ends && (
        <EdgeLabelRenderer>
          <End {...at(sx, sy, props.sourcePosition, d.ends[0])} l={d.ends[0]} />
          <End {...at(tx, ty, props.targetPosition, d.ends[1])} l={d.ends[1]} />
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
