"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  MiniMap,
  ConnectionMode,
  SelectionMode,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Node,
  type Edge,
  type Connection,
  type Viewport,
} from "@xyflow/react";
import { AlertTriangle, FlaskConical, LayoutGrid, Minus, Play, Plus, Redo2, Scan, Tags, Undo2 } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Device, DeviceType } from "@/lib/models/device";
import { NetInterface } from "@/lib/models/interface";
import { chassisKind } from "@/lib/switch3d/model";
import type { NetworkState } from "@/lib/models/topology";
import { connectionFor } from "@/lib/models/topology";
import { DeviceNode, nodeData, PORT_STATE } from "./DeviceNode";
import { EndLabel, PacketEdge, PacketEdgeData } from "./PacketEdge";
import { deviceVisual } from "./deviceIcons";
import { usePacketPlayer } from "@/components/switch3d/packetPlayer";
import { IconButton } from "@/components/ui/kit";
import { useItemMenu } from "./ItemMenu";
import { packetKey } from "@/lib/trace/journey";

const nodeTypes = { device: DeviceNode };
const edgeTypes = { packet: PacketEdge };
/** With more cables than this the port labels start off. */
const LABELS_MAX = 14;

function vlanLabel(d: Device, i: NetInterface): string | undefined {
  if (d.type !== "switch" || i.management || i.ipv4.length) return undefined;
  if (i.vlan.mode === "trunk") return `trunk ${i.vlan.allowedVlans.filter((v) => v !== 1).slice(0, 4).join(",")}${i.vlan.allowedVlans.length > 5 ? "…" : ""}`;
  return i.vlan.accessVlan > 1 ? `VLAN ${i.vlan.accessVlan}` : undefined;
}

/** The same object as before when nothing in it changed, so React Flow does not redraw it. */
function keep<T extends { id: string }>(prev: T[], next: T[], same: (x: T) => string): T[] {
  const old = new Map(prev.map((x) => [x.id, x]));
  const out = next.map((n) => {
    const o = old.get(n.id);
    return o && same(o) === same(n) ? o : n;
  });
  return out.length === prev.length && out.every((x, i) => x === prev[i]) ? prev : out;
}

/** Port names are wider than the distance between ports: each goes into the nearest row below the device where it fits. */
function labelLanes(net: NetworkState): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of Object.values(net.devices)) {
    const { ports, width } = nodeData(d, net.devices);
    const ends = { top: [] as number[], bottom: [] as number[] };
    ports.forEach((p, n) => {
      const i = d.interfaces.find((x) => x.id === p.id)!;
      if (!i.connectedTo) return;
      const row = ends[p.top ? "top" : "bottom"];
      const x = ((n + 1) / (ports.length + 1)) * width;
      const half = (`${i.name} ${vlanLabel(d, i) ?? ""}`.trim().length * 5.9 + 10) / 2;
      const free = row.findIndex((end) => end <= x - half);
      const lane = free < 0 ? row.length : free;
      row[lane] = x + half;
      out.set(i.id, lane);
    });
  }
  return out;
}

interface Props {
  onFeatures(): void;
  onDevices(): void;
  /** A device dropped on the canvas, at flow coordinates. */
  onDropDevice(type: DeviceType, at: { x: number; y: number }): void;
  /** Make the inspector visible. */
  onEdit(): void;
  labels: boolean | null;
  setLabels(on: boolean): void;
  /** The lab is still being opened: it is not empty yet. */
  loading?: boolean;
}

/** Where the user left the view of this lab, for when they come back from the realistic view. */
let left: { sessionId: string | null; view: Viewport } | null = null;

function CanvasInner({ onFeatures, onDevices, onDropDevice, onEdit, labels: labelsPref, setLabels, loading }: Props) {
  const network = useLabStore((s) => s.network);
  const selectedDeviceId = useLabStore((s) => s.selectedDeviceId);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const selectedCable = useLabStore((s) => s.selectedConnectionId);
  const canUndo = useLabStore((s) => s.past.length > 0);
  const canRedo = useLabStore((s) => s.future.length > 0);
  const events = useLabStore((s) => s.events);
  const act = useLabStore.getState;

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge<PacketEdgeData>>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { screenToFlowPosition, fitView, zoomIn, zoomOut, setViewport } = useReactFlow();
  const { hop, hops, hopMs, run } = usePacketPlayer();
  /** The cables the last command's packets crossed. */
  const path = useMemo(() => new Set(hops.map((h) => connectionFor(network, h.fromDeviceId, h.fromIfaceId)?.id).filter(Boolean)), [hops, network]);
  /** The device that dropped the packet of the hop shown (the last one once playback ended). */
  const dropAt = useMemo(() => {
    const h = hop ?? hops[hops.length - 1];
    const key = h?.frame && packetKey(h.frame);
    return key && events.some((e) => e.type === "FRAME_DROPPED" && e.deviceId === h.toDeviceId && !!e.frame && packetKey(e.frame) === key) ? h.toDeviceId : undefined;
  }, [hop, hops, events]);
  const canvasRef = useRef<HTMLDivElement>(null);
  const item = useItemMenu(onEdit);
  const labels = labelsPref ?? network.connections.length <= LABELS_MAX;

  /** The device and cable of the event picked in the timeline. */
  const picked = useMemo(() => {
    const e = events.find((x) => x.id === selectedEventId);
    return { device: e?.deviceId, edge: e?.link && connectionFor(network, e.link.fromDeviceId, e.link.fromInterfaceId)?.id };
  }, [events, selectedEventId, network]);

  useEffect(() => {
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]));
      const next = Object.values(network.devices).map((d): Node => {
        const o = old.get(d.id);
        const glow = dropAt === d.id ? PORT_STATE["admin-down"].color : hop?.toDeviceId === d.id ? hop.color : !hop && picked.device === d.id ? "#22d3ee" : undefined;
        return {
          ...o, // selection, measured size and a drag in progress belong to React Flow
          id: d.id,
          type: "device",
          position: o?.dragging ? o.position : { x: d.ui.x, y: d.ui.y },
          data: nodeData(d, network.devices),
          style: glow ? { filter: `drop-shadow(0 0 9px ${glow})` } : undefined,
        };
      });
      return keep(prev, next, (n) => JSON.stringify([n.position, n.data, n.style, n.selected]));
    });
  }, [network, picked.device, hop, dropAt, setNodes]);

  // A device selected elsewhere (terminal tab, timeline) becomes the selection here.
  useEffect(() => {
    setNodes((prev) => (selectedDeviceId && prev.find((n) => n.id === selectedDeviceId)?.selected ? prev : prev.map((n) => (!!n.selected === (n.id === selectedDeviceId) ? n : { ...n, selected: n.id === selectedDeviceId }))));
  }, [selectedDeviceId, setNodes]);

  useEffect(() => {
    const lanes = labels ? labelLanes(network) : new Map<string, number>();
    const next = network.connections.map((c): Edge<PacketEdgeData> => {
      const [da, db] = [network.devices[c.a.deviceId], network.devices[c.b.deviceId]];
      const ia = da?.interfaces.find((i) => i.id === c.a.interfaceId);
      const ib = db?.interfaces.find((i) => i.id === c.b.interfaceId);
      const up = c.state === "up" && ia?.operState === "up" && ib?.operState === "up";
      const shut = ia?.adminState === "down" || ib?.adminState === "down";
      const ids = [c.a.interfaceId, c.b.interfaceId];
      const onThis = hop && ids.includes(hop.fromIfaceId) && ids.includes(hop.toIfaceId);
      const near = !!selectedDeviceId && (c.a.deviceId === selectedDeviceId || c.b.deviceId === selectedDeviceId);
      const end = (d?: Device, i?: NetInterface): EndLabel => ({ port: i?.name ?? "?", vlan: d && i && vlanLabel(d, i), lane: i && lanes.get(i.id) });
      return {
        id: c.id,
        type: "packet",
        source: c.a.deviceId,
        sourceHandle: c.a.interfaceId,
        target: c.b.deviceId,
        targetHandle: c.b.interfaceId,
        data: {
          ...(onThis ? { hop, forward: c.a.interfaceId === hop.fromIfaceId, ms: hopMs, animKey: `${hop.id}-${run}` } : {}),
          ...(labels ? { ends: [end(da, ia), end(db, ib)] as [EndLabel, EndLabel], mid: up ? undefined : shut ? "shut down" : "link down" } : {}),
          ...(near ? { near } : {}),
          ...(path.has(c.id) ? { path: true } : {}),
        },
        className: c.id === picked.edge ? "active-edge" : undefined,
        style: {
          // The colours of the port dots: green up, amber down, red shut down.
          stroke: c.color ?? (up ? PORT_STATE.active.color : shut ? PORT_STATE["admin-down"].color : PORT_STATE.down.color),
          strokeWidth: near ? 3 : c.color ? 2.5 : 2,
          strokeOpacity: near ? 1 : up ? 0.55 : 0.7,
          strokeDasharray: up ? undefined : "6 4",
        },
      };
    });
    setEdges((prev) => {
      return keep(prev, next.map((e) => (e.id === selectedCable ? { ...e, selected: true } : e)), (e) => JSON.stringify([e.source, e.target, e.data && { ...e.data, hop: undefined }, e.className, e.style, e.selected]));
    });
  }, [network, picked.edge, hop, hopMs, run, labels, selectedCable, selectedDeviceId, path, setEdges]);

  // Fit when another lab is opened, and keep it fitted while panels open and close, until the user moves the view.
  const touched = useRef(false);
  const fit = useCallback((ms = 300) => void fitView({ duration: ms, padding: { top: "64px", bottom: canvasRef.current!.clientHeight < 300 ? "12px" : "64px", x: canvasRef.current!.clientWidth < 500 ? "40px" : 0.08 }, maxZoom: 1.25 }), [fitView]);
  const sessionId = useLabStore((s) => s.currentSessionId);
  const firstDevice = Object.keys(network.devices)[0];
  const deviceCount = Object.keys(network.devices).length;
  useEffect(() => {
    const same = left?.sessionId === sessionId ? left!.view : undefined;
    touched.current = !!same;
    const t = setTimeout(() => (same ? void setViewport(same) : fit(0)), 60); // after React Flow measured the nodes
    return () => clearTimeout(t);
  }, [sessionId, firstDevice, fit, setViewport]);
  useEffect(() => {
    const t = setTimeout(() => !touched.current && fit(), 80); // a device added from the list may be outside the view
    return () => clearTimeout(t);
  }, [deviceCount, fit]);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => !touched.current && fit(), 120);
    });
    ro.observe(canvasRef.current!);
    return () => {
      ro.disconnect();
      clearTimeout(t);
    };
  }, [fit]);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 3500);
  }, []);

  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.source || !c.target || !c.sourceHandle || !c.targetHandle) return;
      const res = act().connect(c.source, c.sourceHandle, c.target, c.targetHandle, { autoDhcp: true });
      if (!res.ok) flash(res.error ?? "These ports cannot be connected");
    },
    [act, flash],
  );

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const type = e.dataTransfer.getData("application/device-type") as DeviceType;
    if (!type) return;
    touched.current = true; // the view must not jump under a device being placed
    const at = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    onDropDevice(type, { x: at.x - 66, y: at.y - 28 });
  };

  return (
    <div ref={canvasRef} className="relative h-full w-full bg-canvas" onDrop={onDrop} onDragOver={(e) => e.preventDefault()} data-testid="topology">
      {item.menu}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        connectionMode={ConnectionMode.Loose}
        selectionMode={SelectionMode.Partial}
        multiSelectionKeyCode={["Shift", "Meta", "Control"]}
        deleteKeyCode={["Delete", "Backspace"]}
        minZoom={0.15}
        nodeDragThreshold={4} // a click that shakes a little is not a move
        onConnect={onConnect}
        onMoveStart={(e) => e && (touched.current = true)}
        onMoveEnd={(_, view) => (left = touched.current ? { sessionId, view } : null)}
        onNodeClick={(e, node) => !e.shiftKey && !e.ctrlKey && !e.metaKey && act().selectDevice(node.id)}
        onNodeDoubleClick={(_, node) => {
          const t = network.devices[node.id]?.type;
          if (t && chassisKind(t)) act().openDeviceView(node.id);
        }}
        onNodeDragStop={(_, __, moved) => act().transact(() => moved.forEach((n) => act().moveDevice(n.id, n.position.x, n.position.y)))}
        onDelete={({ nodes: ns, edges: es }) =>
          act().transact(() => {
            es.forEach((e) => act().disconnect(e.id));
            ns.forEach((n) => act().removeDevice(n.id));
          })
        }
        onPaneClick={() => {
          act().selectDevice(undefined);
          act().selectEvent(undefined);
        }}
        onEdgeClick={(_, edge) => act().selectConnection(edge.id)}
        onNodeContextMenu={(e, node) => item.open("device", node.id)(e)}
        onEdgeContextMenu={(e, edge) => item.open("cable", edge.id)(e)}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="rgb(var(--edge))" />
        {deviceCount > 8 && <MiniMap pannable zoomable position="top-right" style={{ width: 150, height: 100, marginTop: 52 }} nodeColor={(n) => deviceVisual((n.data as { type: DeviceType }).type).accent} maskColor="rgb(var(--canvas) / 0.65)" />}
      </ReactFlow>

      {(deviceCount > 0 || canUndo || canRedo) && (
        <div role="toolbar" aria-label="Canvas" className="absolute bottom-3 left-3 z-10 flex items-center rounded-md border border-edge bg-panel/95 p-0.5 shadow">
          <IconButton label="Zoom out" onClick={() => ((touched.current = true), void zoomOut({ duration: 150 }))} className="!h-7">
            <Minus size={14} />
          </IconButton>
          <IconButton label="Zoom in" onClick={() => ((touched.current = true), void zoomIn({ duration: 150 }))} className="!h-7">
            <Plus size={14} />
          </IconButton>
          <IconButton label="Show everything" onClick={() => ((touched.current = false), fit())} className="!h-7">
            <Scan size={14} />
          </IconButton>
          <span className="mx-0.5 h-4 w-px bg-edge" />
          <IconButton label="Undo (Ctrl+Z)" onClick={() => act().undo()} disabled={!canUndo} className="!h-7">
            <Undo2 size={14} />
          </IconButton>
          <IconButton label="Redo (Ctrl+Shift+Z)" onClick={() => act().redo()} disabled={!canRedo} className="!h-7">
            <Redo2 size={14} />
          </IconButton>
          <span className="mx-0.5 h-4 w-px bg-edge" />
          <IconButton
            label="Arrange devices automatically"
            onClick={() => {
              act().autoLayout();
              touched.current = false;
              setTimeout(() => fit(), 60);
            }}
            className="!h-7"
          >
            <LayoutGrid size={14} />
          </IconButton>
          <IconButton label={labels ? "Hide port and VLAN labels" : "Show port and VLAN labels"} active={labels} onClick={() => setLabels(!labels)} className="!h-7">
            <Tags size={14} />
          </IconButton>
        </div>
      )}

      {deviceCount === 0 && !loading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
          <div className="pointer-events-auto text-center">
            <h2 className="text-base font-semibold text-fg">This lab is empty</h2>
            <p className="mt-1 text-xs text-muted">Add devices, then drag from port to port to connect them.</p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button className="btn-primary flex items-center gap-2 text-xs" onClick={onDevices}>
                <Plus size={14} /> Add devices
              </button>
              <button className="btn flex items-center gap-2 text-xs" onClick={() => act().loadSample()}>
                <Play size={14} /> Sample lab
              </button>
              <button className="btn flex items-center gap-2 text-xs" onClick={onFeatures}>
                <FlaskConical size={14} /> Feature labs
              </button>
            </div>
          </div>
        </div>
      )}

      {notice && (
        <div role="alert" className="absolute left-1/2 top-14 z-20 flex -translate-x-1/2 items-center gap-2 rounded-md border border-danger/50 bg-panel px-3 py-2 text-xs text-fg shadow-lg">
          <AlertTriangle size={14} className="shrink-0 text-danger" /> {notice}
        </div>
      )}
    </div>
  );
}

export function TopologyCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
