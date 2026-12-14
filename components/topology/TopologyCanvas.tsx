"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ConnectionMode,
  SelectionMode,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Node,
  type Edge,
  type Connection,
} from "@xyflow/react";
import { AlertTriangle, FolderOpen, LayoutGrid, Play, Plus, Tags } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Device, DeviceType } from "@/lib/models/device";
import { NetInterface } from "@/lib/models/interface";
import { chassisKind, speedLabel } from "@/lib/switch3d/model";
import { connectionFor } from "@/lib/models/topology";
import { DeviceNode, nodeData, PORT_STATE } from "./DeviceNode";
import { EndLabel, PacketEdge, PacketEdgeData } from "./PacketEdge";
import { deviceVisual } from "./deviceIcons";
import { usePacketPlayer } from "@/components/switch3d/packetPlayer";
import { CableColorPicker } from "@/components/switch3d/CableColorPicker";
import { IconButton, useStored } from "@/components/ui/kit";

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

function CanvasInner({ onOpenLabs, onOpenDevices }: { onOpenLabs(): void; onOpenDevices(): void }) {
  const network = useLabStore((s) => s.network);
  const selectedDeviceId = useLabStore((s) => s.selectedDeviceId);
  const selectedEventId = useLabStore((s) => s.selectedEventId);
  const events = useLabStore((s) => s.events);
  const act = useLabStore.getState;

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge<PacketEdgeData>>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { screenToFlowPosition, fitView } = useReactFlow();
  const { hop, hopMs, run } = usePacketPlayer();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState<{ id: string; x: number; y: number; title: string } | null>(null);
  const [labelsPref, setLabels] = useStored<boolean | null>("lab-cable-labels", null);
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
        const glow = hop?.toDeviceId === d.id ? hop.color : !hop && picked.device === d.id ? "#22d3ee" : undefined;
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
  }, [network, picked.device, hop, setNodes]);

  // A device selected elsewhere (terminal tab, timeline) becomes the selection here.
  useEffect(() => {
    setNodes((prev) => (selectedDeviceId && prev.find((n) => n.id === selectedDeviceId)?.selected ? prev : prev.map((n) => (!!n.selected === (n.id === selectedDeviceId) ? n : { ...n, selected: n.id === selectedDeviceId }))));
  }, [selectedDeviceId, setNodes]);

  useEffect(() => {
    const next = network.connections.map((c): Edge<PacketEdgeData> => {
      const [da, db] = [network.devices[c.a.deviceId], network.devices[c.b.deviceId]];
      const ia = da?.interfaces.find((i) => i.id === c.a.interfaceId);
      const ib = db?.interfaces.find((i) => i.id === c.b.interfaceId);
      const up = c.state === "up" && ia?.operState === "up" && ib?.operState === "up";
      const shut = ia?.adminState === "down" || ib?.adminState === "down";
      const ids = [c.a.interfaceId, c.b.interfaceId];
      const onThis = hop && ids.includes(hop.fromIfaceId) && ids.includes(hop.toIfaceId);
      const end = (d?: Device, i?: NetInterface): EndLabel => ({ port: i?.name ?? "?", vlan: d && i && vlanLabel(d, i), lane: d && i && d.interfaces.filter((x) => !x.management && !x.logical).length > 1 ? d.interfaces.indexOf(i) % 2 : 0 });
      return {
        id: c.id,
        type: "packet",
        source: c.a.deviceId,
        sourceHandle: c.a.interfaceId,
        target: c.b.deviceId,
        targetHandle: c.b.interfaceId,
        data: {
          ...(onThis ? { hop, forward: c.a.interfaceId === hop.fromIfaceId, ms: hopMs, animKey: `${hop.id}-${run}` } : {}),
          ...(labels ? { ends: [end(da, ia), end(db, ib)] as [EndLabel, EndLabel], mid: up ? (ia?.speed ? speedLabel(ia.speed) : undefined) : shut ? "shut down" : "link down" } : {}),
        },
        className: c.id === picked.edge ? "active-edge" : undefined,
        style: {
          stroke: c.color ?? (up ? "#64748b" : shut ? PORT_STATE["admin-down"].color : PORT_STATE.down.color),
          strokeWidth: c.color ? 2.5 : 2,
          strokeOpacity: up ? 1 : 0.7,
          strokeDasharray: up ? undefined : "6 4",
        },
      };
    });
    setEdges((prev) => {
      const sel = new Map(prev.map((e) => [e.id, e.selected]));
      return keep(prev, next.map((e) => (sel.get(e.id) ? { ...e, selected: true } : e)), (e) => JSON.stringify([e.source, e.target, e.data && { ...e.data, hop: undefined }, e.className, e.style, e.selected]));
    });
  }, [network, picked.edge, hop, hopMs, run, labels, setEdges]);

  // Fit when another lab is opened, and keep it fitted while panels open and close, until the user moves the view.
  const touched = useRef(false);
  const fit = useCallback((ms = 300) => void fitView({ duration: ms, padding: 0.18, maxZoom: 1.25 }), [fitView]);
  const sessionId = useLabStore((s) => s.currentSessionId);
  const firstDevice = Object.keys(network.devices)[0];
  useEffect(() => {
    touched.current = false;
    const t = setTimeout(() => fit(0), 60); // after React Flow measured the nodes
    return () => clearTimeout(t);
  }, [sessionId, firstDevice, fit]);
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
    const ports = Number(e.dataTransfer.getData("application/device-ports")) || undefined;
    touched.current = true; // the view must not jump under a device being placed
    const at = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    act().addDevice(type, { x: at.x - 66, y: at.y - 28 }, ports);
  };

  const count = Object.keys(network.devices).length;
  return (
    <div ref={canvasRef} className="relative h-full w-full bg-canvas" onDrop={onDrop} onDragOver={(e) => e.preventDefault()} data-testid="topology">
      {picker && <CableColorPicker connectionId={picker.id} x={picker.x} y={picker.y} title={picker.title} onClose={() => setPicker(null)} />}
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
        onConnect={onConnect}
        onMoveStart={(e) => e && (touched.current = true)}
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
          setPicker(null);
        }}
        onEdgeClick={(e, edge) => {
          const r = canvasRef.current!.getBoundingClientRect();
          const c = network.connections.find((x) => x.id === edge.id);
          const name = (id?: string) => (id ? network.devices[id]?.name : "") ?? "";
          setPicker({ id: edge.id, x: Math.min(e.clientX - r.left + 8, r.width - 270), y: e.clientY - r.top + 8, title: c ? `${name(c.a.deviceId)} ↔ ${name(c.b.deviceId)}` : "" });
        }}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="rgb(var(--edge))" />
        <Controls showInteractive={false} onFitView={() => (touched.current = false)} fitViewOptions={{ duration: 300, padding: 0.18, maxZoom: 1.25 }} />
        {count > 8 && <MiniMap pannable zoomable style={{ width: 150, height: 100 }} nodeColor={(n) => deviceVisual((n.data as { type: DeviceType }).type).accent} maskColor="rgb(var(--canvas) / 0.65)" />}
      </ReactFlow>

      {count > 0 && (
        <div className="absolute bottom-3 left-14 z-10 flex items-center gap-1 rounded-md border border-edge bg-panel/95 p-0.5 shadow">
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

      {count === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
          <div className="pointer-events-auto w-full max-w-sm rounded-xl border border-edge bg-panel p-5 text-center shadow-xl">
            <h2 className="text-base font-semibold text-fg">This lab is empty</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">Add devices and connect their ports, or start from a lab that already works.</p>
            <div className="mt-4 flex flex-col gap-2">
              <button className="btn-primary flex items-center justify-center gap-2" onClick={() => act().loadSample()}>
                <Play size={15} /> Load sample lab
              </button>
              <button className="btn flex items-center justify-center gap-2" onClick={onOpenDevices}>
                <Plus size={15} /> Add devices
              </button>
              <button className="btn flex items-center justify-center gap-2" onClick={onOpenLabs}>
                <FolderOpen size={15} /> Open a saved lab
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

export function TopologyCanvas(props: { onOpenLabs(): void; onOpenDevices(): void }) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
