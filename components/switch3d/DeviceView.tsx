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
import { Device } from "@/lib/models/device";
import { ChassisKind, activityOf, chassisKind, cpuView, hopUsesCpu, peerOf, portViews } from "@/lib/switch3d/model";
import { PacketToolbar, usePacketPlayer } from "./packetPlayer";
import { AsicView } from "./AsicView";
import { CSS } from "./styles";
import { FaceProps, InternetFace, PcRear, RouterFace, ServerRear, SwitchFace } from "./faces";
import { DevicePacket, Internals, InternetInternals } from "./internals";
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
  const device = useLabStore((s) => (s.deviceViewId ? s.network.devices[s.deviceViewId] : undefined));
  const close = useLabStore((s) => s.closeDeviceView);
  const kind = device && chassisKind(device.type);
  useEscape(close, !!kind);
  if (!device || !kind) return null;
  return <Stage key={device.id} device={device} kind={kind} onClose={close} />;
}

/** The drawing only. What a port, the CPU or the operating system is doing is in the inspector. */
function Stage({ device, kind, onClose }: { device: Device; kind: ChassisKind; onClose: () => void }) {
  const net = useLabStore((s) => s.network);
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

  // Activity: a port's LED blinks (and a dot runs along its trace) when its frame
  // counters moved in the last 150 ms. The CPU path: switch = more traps; others = any port.
  const last = useRef<Record<string, number>>({});
  const lastCpu = useRef(-1);
  const [active, setActive] = useState<Set<string>>(new Set());
  const [cpuActive, setCpuActive] = useState(false);
  useEffect(() => {
    const t = setInterval(() => {
      const d = useLabStore.getState().network.devices[device.id];
      if (!d) return;
      const next = new Set<string>();
      for (const i of d.interfaces) {
        const n = activityOf(i.statistics);
        if (last.current[i.id] !== undefined && n !== last.current[i.id]) next.add(i.id);
        last.current[i.id] = n;
      }
      setActive(next);
      if (kind === "switch") {
        const trapped = cpuView(d).totalTrapped;
        setCpuActive(lastCpu.current >= 0 && trapped !== lastCpu.current);
        lastCpu.current = trapped;
      } else setCpuActive(next.size > 0);
    }, 150);
    return () => clearInterval(t);
  }, [device.id, kind]);

  // Fit the fixed-size box into the space it has, both width and height.
  const rootRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 1200, h: 700 });
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const CHROME = 92; // the toolbar, and the note under the inside view
  const wanted = shot === "inside" ? D * 0.95 + 60 : H + 190; // projected box height at scale 1
  const scale = Math.max(0.2, Math.min(1.5, (room.w - 48) / ((W * 1600) / (1600 - D / 2)), (room.h - CHROME) / wanted));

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

  const face: FaceProps = {
    device,
    ports,
    active,
    sel,
    onSelect: (id) => select(device.id, id),
    mgmt: mgmt ? { id: mgmt.id, up: mgmt.operState === "up", peer: peerOf(net, device, mgmt)?.deviceName, active: active.has(mgmt.id) } : undefined,
    packets: devPacket ? { [devPacket.ifaceId]: { label: devPacket.hop.label, color: devPacket.hop.color, dir: devPacket.dir, ms: devPacket.ms, key: devPacket.animKey } } : undefined,
  };
  const mgmtIp = mgmt?.ipv4[0]?.address ?? "—";
  const oled: [string, string, string] =
    oledPage === 1 ? ["MGMT eth0", mgmtIp, `LINKS ${linksUp}/${ports.length}`] : oledPage === 2 ? ["CPU (hostif)", `${cpu?.totalTrapped ?? 0} pkts`, "trapped total"] : [device.name.toUpperCase(), "SONiC", `LINKS ${linksUp}/${ports.length}`];
  const others = Object.values(net.devices)
    .filter((d) => chassisKind(d.type))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return (
    <div ref={rootRef} data-theme="dark" className="absolute inset-0 z-[35] flex flex-col overflow-hidden bg-[#0b0d11] text-fg" aria-label={`${device.name} hardware view`} role="region">
      <style>{CSS}</style>
      <div className="flex h-12 shrink-0 items-center gap-2 pl-2 pr-24">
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
        <div className="hidden min-w-0 lg:block">
          <PacketToolbar p={player} />
        </div>
      </div>
      <div className="px-2 pb-1 lg:hidden">
        <PacketToolbar p={player} />
      </div>
      {shot === "asic" && <AsicView device={device} player={player} />}
      <div className={`sw-stage relative min-h-0 flex-1 items-center justify-center overflow-hidden ${shot === "asic" ? "hidden" : "flex"}`}>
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
                <InternetInternals W={W} D={D} ports={ports} active={active} packet={devPacket} />
              ) : shot === "inside" && kind !== "internet" ? (
                <Internals kind={kind} W={W} D={D} ports={ports} active={active} cpuActive={cpuActive} cpu={cpu} mgmtActive={face.mgmt?.active ?? false} hasMgmt={!!mgmt} mgmtId={mgmt?.id} sel={sel} packet={devPacket} />
              ) : (
                <div className={kind === "internet" ? "sw-lid sw-ont" : host ? "sw-lid sw-steel" : "sw-lid"} />
              )}
            </div>
            <div className="sw-face sw-side" style={{ width: D, height: H, left: (W - D) / 2, transform: `rotateY(90deg) translateZ(${W / 2}px)` }} />
            <div className="sw-face sw-side" style={{ width: D, height: H, left: (W - D) / 2, transform: `rotateY(-90deg) translateZ(${W / 2}px)` }} />
          </div>
        </div>
      </div>

      {shot === "inside" && (
        <p className="shrink-0 px-4 py-2 text-center text-[11px] text-muted">
          A drawing of the parts and the way of a packet through them, not the real board layout.{kind === "switch" && " Traffic between ports stays in the switching chip; only packets for the switch itself go to the CPU."}
        </p>
      )}
    </div>
  );
}
