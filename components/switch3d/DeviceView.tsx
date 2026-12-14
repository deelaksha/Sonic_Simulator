"use client";
/**
 * Hardware view of a device, drawn as a real box in CSS 3D seen from fixed camera
 * positions (no free rotation): the panel where its network ports are, an angled
 * view, and "inside" (lid off: where a packet goes inside the box).
 *   switch → 1U SONiC switch faceplate · router → 1U router faceplate
 *   pc     → desktop rear I/O panel   · server (and DHCP/DNS/NTP servers) → 1U server rear
 * Takes the place of the canvas; the inspector shows the port that is picked here.
 * All data comes from the live simulated device (lib/switch3d/model.ts).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ExternalLink } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { Device } from "@/lib/models/device";
import type { NetworkState } from "@/lib/models/topology";
import { ChassisKind, chassisKind, cpuView, hopUsesCpu, peerOf, portViews } from "@/lib/switch3d/model";
import { PacketToolbar, usePacketPlayer } from "./packetPlayer";
import { AsicView } from "./AsicView";
import { CSS } from "./styles";
import { FaceProps, InternetFace, PcRear, RouterFace, ServerRear, SwitchFace } from "./faces";
import { boardPart, PartId } from "@/lib/switch3d/board";
import { Facts, Grid } from "@/components/inspector/fields";
import { DevicePacket, Internals, InternetInternals, PortFlow } from "./internals";
import { IconButton, useEscape } from "@/components/ui/kit";
import { openHardwareTab } from "@/components/shell/lab-link";

/** Box size per kind (px): width, panel height, depth. */
const SIZE: Record<ChassisKind, { W: number; H: number; D: number }> = {
  switch: { W: 980, H: 118, D: 440 },
  router: { W: 980, H: 118, D: 400 },
  server: { W: 980, H: 118, D: 520 },
  pc: { W: 760, H: 172, D: 420 },
  internet: { W: 720, H: 150, D: 400 },
};

const NO_FLOW: PortFlow = new Map();
type Shot = "face" | "angled" | "inside" | "asic";
/** Kept while going from device to device, and back to the lab. */
let lastShot: Shot = "angled";
const SHOTS: Record<Shot, { rx: number; ry: number }> = {
  face: { rx: 0, ry: 0 },
  angled: { rx: 14, ry: -18 },
  inside: { rx: 58, ry: 0 },
  asic: { rx: 0, ry: 0 }, // not a side of the box: components/switch3d/AsicView.tsx
};

export function DeviceView() {
  const id = useLabStore((s) => s.deviceViewId);
  const net = useLabSlowly((s) => s.network);
  const device = id ? net.devices[id] : undefined;
  const close = useLabStore((s) => s.closeDeviceView);
  const kind = device && chassisKind(device.type);
  useEscape(close, !!kind);
  if (!device || !kind) return null;
  return <Stage key={device.id} net={net} device={device} kind={kind} onClose={close} />;
}

/** The drawing only. What a port, the CPU or the operating system is doing is in the inspector. */
function Stage({ net, device, kind, onClose }: { net: NetworkState; device: Device; kind: ChassisKind; onClose: () => void }) {
  const ports = useMemo(() => portViews(device, net), [device, net]);
  const cpu = useMemo(() => (kind === "switch" ? cpuView(device) : undefined), [device, kind]);
  const mgmt = device.interfaces.find((i) => i.management);
  const sel = useLabStore((s) => s.selectedInterfaceId);
  const select = useLabStore((s) => s.selectInterface);
  const { W, H, D } = SIZE[kind];
  const host = kind === "pc" || kind === "server" || kind === "internet";

  const [shot, setShot] = useState<Shot>(lastShot === "asic" && kind !== "switch" ? "inside" : lastShot);
  useEffect(() => void (lastShot = shot), [shot]);
  const [oledPage, setOledPage] = useState(0);
  const rot = SHOTS[shot];

  // Activity: a port's LED blinks (and a dot runs along its trace, for one beat) when its frame
  // counters moved since the last beat. The CPU path: switch = more traps; others = any port.
  const last = useRef<Record<string, [number, number]>>({});
  const lastCpu = useRef(-1);
  const [flow, setFlow] = useState<PortFlow>(new Map());
  const [beat, setBeat] = useState(0);
  const [part, setPart] = useState<PartId>("fwd");
  const [cpuActive, setCpuActive] = useState(false);
  useEffect(() => {
    const t = setInterval(() => {
      const d = useLabStore.getState().network.devices[device.id];
      if (!d) return;
      const next: PortFlow = new Map();
      for (const i of d.interfaces) {
        const { rxFrames: rx, txFrames: tx } = i.statistics;
        const was = last.current[i.id] ?? [rx, tx];
        if (rx !== was[0] || tx !== was[1]) next.set(i.id, rx - was[0] >= tx - was[1] ? "in" : "out");
        last.current[i.id] = [rx, tx];
      }
      setFlow((old) => (old.size || next.size ? next : old));
      if (next.size) setBeat((b) => b + 1);
      if (kind === "switch") {
        const trapped = cpuView(d).totalTrapped;
        setCpuActive(lastCpu.current >= 0 && trapped !== lastCpu.current);
        lastCpu.current = trapped;
      } else setCpuActive(next.size > 0);
    }, 600);
    return () => clearInterval(t);
  }, [device.id, kind]);

  // Fit the fixed-size box into the space it has, both width and height.
  const rootRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 1200, h: 700 });
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => el.clientWidth && setRoom({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const wanted = shot === "inside" ? D * 0.95 + 60 : H + 190; // projected box height at scale 1
  const scale = Math.max(0.2, Math.min(1.5, (room.w - 48) / ((W * 1600) / (1600 - D / 2)), (room.h - 12) / wanted));

  const linksUp = ports.filter((p) => p.oper === "up").length;

  // Packet animation: the current hop of the last command, if it enters or leaves this device.
  const player = usePacketPlayer();
  const hop = player.hop;
  const devPacket: DevicePacket | undefined = !hop
    ? undefined
    : hop.toDeviceId === device.id
      ? { hop, ifaceId: hop.toIfaceId, dir: "in", cpu: hopUsesCpu(device, hop, "in"), ms: player.hopMs, animKey: `${hop.id}-${player.run}` }
      : hop.fromDeviceId === device.id
        ? { hop, ifaceId: hop.fromIfaceId, dir: "out", cpu: hopUsesCpu(device, hop, "out"), ms: player.hopMs, animKey: `${hop.id}-${player.run}` }
        : undefined;

  const dots = hop ? NO_FLOW : flow; // a packet that is played is drawn with its label instead

  const face: FaceProps = {
    device,
    ports,
    active: flow,
    sel,
    onSelect: (id) => select(device.id, id),
    mgmt: mgmt ? { id: mgmt.id, up: mgmt.operState === "up", peer: peerOf(net, device, mgmt)?.deviceName, active: flow.has(mgmt.id) } : undefined,
    packets: devPacket ? { [devPacket.ifaceId]: { label: devPacket.hop.label, color: devPacket.hop.color, dir: devPacket.dir, ms: devPacket.ms, key: devPacket.animKey } } : undefined,
  };
  const mgmtIp = mgmt?.ipv4[0]?.address ?? "—";
  const oled: [string, string, string] =
    oledPage === 1 ? ["MGMT eth0", mgmtIp, `LINKS ${linksUp}/${ports.length}`] : oledPage === 2 ? ["CPU (hostif)", `${cpu?.totalTrapped ?? 0} pkts`, "trapped total"] : [device.name.toUpperCase(), "SONiC", `LINKS ${linksUp}/${ports.length}`];
  const others = Object.values(net.devices)
    .filter((d) => chassisKind(d.type))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return (
    <div data-theme="dark" className="absolute inset-0 z-[35] flex flex-col overflow-hidden bg-[#0b0d11] text-fg" aria-label={`${device.name} hardware view`} role="region">
      <style>{CSS}</style>
      <div className="mr-24 flex h-12 shrink-0 items-center gap-2 overflow-x-auto pl-2 [scrollbar-width:none] [&>*]:shrink-0">
        <button onClick={onClose} className="flex h-8 items-center gap-1 rounded-md px-2 text-xs text-fg2 hover:bg-panel-3" title="Back to the lab (Esc)">
          <ChevronLeft size={14} /> Back
        </button>
        <select value={device.id} onChange={(e) => useLabStore.getState().openDeviceView(e.target.value)} aria-label="Device shown" className="h-8 max-w-[10rem] rounded-md border border-edge bg-panel-2 px-2 text-xs font-semibold text-fg">
          {others.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <div className="flex h-8 rounded-md border border-edge bg-panel p-0.5 text-[11px]" role="group" aria-label="Side shown">
          {(["face", "angled", "inside", ...(kind === "switch" ? ["asic" as const] : [])] as const).map((v) => (
            <button key={v} onClick={() => setShot(v)} aria-pressed={shot === v} className={`rounded px-2 ${shot === v ? "bg-accent-2/15 text-accent-2" : "text-muted hover:text-fg"}`}>
              {v === "face" ? (kind === "pc" || kind === "server" ? "Back panel" : "Front") : v === "angled" ? "Angled" : v === "inside" ? "Inside" : "Chip"}
            </button>
          ))}
        </div>
        <IconButton label="Open in a new tab (same lab, kept in step)" onClick={() => openHardwareTab(useLabStore.getState().currentSessionId!, device.id)}>
          <ExternalLink size={14} />
        </IconButton>
        <div className="hidden min-w-0 !shrink lg:block">
          <PacketToolbar p={player} />
        </div>
      </div>
      <div className="px-2 pb-1 lg:hidden">
        <PacketToolbar p={player} />
      </div>
      {shot === "asic" && <AsicView device={device} player={player} />}
      <div ref={rootRef} className={`sw-stage relative min-h-0 flex-1 items-center justify-center overflow-hidden ${shot === "asic" ? "hidden" : "flex"}`}>
        <div style={{ transform: `scale(${scale})`, perspective: 1600 }}>
          <div className="sw-box" style={{ width: W, height: H, transform: `rotateX(${-rot.rx}deg) rotateY(${rot.ry}deg)` }}>
            <div className="sw-face" style={{ width: W, height: H, transform: `translateZ(${D / 2}px)` }}>
              {kind === "switch" ? (
                <SwitchFace {...face} oled={oled} onOled={() => setOledPage((oledPage + 1) % 3)} />
              ) : kind === "router" ? (
                <RouterFace {...face} />
              ) : kind === "pc" ? (
                <PcRear {...face} />
              ) : kind === "internet" ? (
                <InternetFace {...face} />
              ) : (
                <ServerRear {...face} />
              )}
            </div>
            <div className="sw-face" style={{ width: W, height: D, top: (H - D) / 2, transform: `rotateX(90deg) translateZ(${H / 2}px)` }}>
              {shot === "inside" && kind === "internet" ? (
                <InternetInternals W={W} D={D} ports={ports} flow={dots} beat={beat} packet={devPacket} />
              ) : shot === "inside" && kind !== "internet" ? (
                <Internals kind={kind} W={W} D={D} ports={ports} flow={dots} beat={beat} part={part} onPart={setPart} cpuActive={cpuActive && !hop} cpu={cpu} mgmtActive={(face.mgmt?.active ?? false) && !hop} hasMgmt={!!mgmt} mgmtId={mgmt?.id} sel={sel} packet={devPacket} />
              ) : (
                <div className={kind === "internet" ? "sw-lid sw-ont" : host ? "sw-lid sw-steel" : "sw-lid"} />
              )}
            </div>
            <div className="sw-face sw-side" style={{ width: D, height: H, left: (W - D) / 2, transform: `rotateY(90deg) translateZ(${W / 2}px)` }} />
            <div className="sw-face sw-side" style={{ width: D, height: H, left: (W - D) / 2, transform: `rotateY(-90deg) translateZ(${W / 2}px)` }} />
          </div>
        </div>
      </div>

      {shot === "inside" && kind !== "internet" && <PartDetails device={device} id={part} onChip={() => setShot("asic")} />}
      {shot === "inside" && <p className="shrink-0 px-4 py-1.5 text-center text-[11px] text-muted">The parts and the way of a packet through them. Not the board layout of a real product.</p>}
    </div>
  );
}

function PartDetails({ device, id, onChip }: { device: Device; id: PartId; onChip(): void }) {
  const p = useMemo(() => boardPart(device, id), [device, id]);
  const select = useLabStore((s) => s.selectInterface);
  return (
    <section aria-label={p.title} aria-live="polite" tabIndex={0} className="mx-3 max-h-[38%] shrink-0 overflow-y-auto rounded-lg border border-edge bg-panel p-3" data-testid="part-details">
      <h3 className="flex items-center gap-3 text-xs font-semibold text-fg">
        {p.title}
        {id === "fwd" && device.type === "switch" && (
          <button onClick={onChip} className="text-[11px] font-normal text-accent-2 hover:underline">
            See the tables and the steps of a packet
          </button>
        )}
      </h3>
      <p className="mb-1.5 mt-0.5 text-[11.5px] text-muted">{p.about}</p>
      <div className="flex flex-wrap gap-x-10 gap-y-2">
        <Facts rows={p.facts} />
        {p.table && (
          <div className="min-w-0">
            <Grid
              head={p.table.head}
              empty="Nothing yet."
              rows={p.table.rows.map((r) =>
                r.port
                  ? [
                      <button key="p" onClick={() => select(device.id, r.port!)} className="text-accent-2 hover:underline">
                        {r.cells[0]}
                      </button>,
                      ...r.cells.slice(1),
                    ]
                  : r.cells,
              )}
            />
          </div>
        )}
      </div>
    </section>
  );
}
