"use client";
/**
 * "Inside" view drawn on the chassis top face. Where a packet goes inside the box:
 *   switch  ports → switching ASIC (forwards in hardware) — PCIe → CPU (control plane only)
 *   router  ports → route processor: the CPU forwards in software and runs the protocols
 *   pc/srv  ports → NIC — PCIe → CPU running the OS network stack and applications
 * Dots run along a trace whenever that path's real counters changed, the way the frames went.
 * Every part can be clicked: lib/switch3d/board.ts has what the device holds there.
 */
import { ChassisKind, CpuView, PacketHop, PortView, fmtBps } from "@/lib/switch3d/model";
import type { PartId } from "@/lib/switch3d/board";
import { PacketOnPath } from "./packetPlayer";

/** The current hop as seen by this device: which port, in or out, and whether the CPU is an end. */
export interface DevicePacket {
  hop: PacketHop;
  ifaceId: string;
  dir: "in" | "out";
  cpu: boolean;
  ms: number;
  animKey: string;
}

/** Which way frames crossed each port since the last beat. */
export type PortFlow = Map<string, "in" | "out">;

function Part({ id, label, part, onPart, children }: { id: PartId; label: string; part?: PartId; onPart(p: PartId): void; children: React.ReactNode }) {
  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-pressed={part === id}
      data-part={id}
      className={`sw-part ${part === id ? "on" : ""}`}
      onClick={() => onPart(id)}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onPart(id))}
    >
      {children}
    </g>
  );
}

interface Chip {
  title: string;
  lines: string[];
  color: string;
}

const CHIPS: Record<Exclude<ChassisKind, "internet">, { fwd: Chip; cpu?: Chip; link?: string }> = {
  switch: {
    fwd: { title: "Switching ASIC (data plane)", lines: ["parse → L2 FDB / L3 LPM lookup", "ACL → QoS queues → egress", "transit traffic never leaves the ASIC"], color: "#38bdf8" },
    cpu: { title: "CPU (control plane)", lines: ["SONiC Linux + containers"], color: "#a78bfa" },
    link: "PCIe · hostif traps (CoPP)",
  },
  router: {
    fwd: { title: "Route processor (CPU)", lines: ["software forwarding: LPM lookup, ARP, TTL−1", "routing protocols run on the same CPU", "every packet is handled in software"], color: "#a78bfa" },
  },
  pc: {
    fwd: { title: "NIC (Ethernet controller)", lines: ["MAC filter · checksum", "DMA to RAM"], color: "#38bdf8" },
    cpu: { title: "CPU — OS network stack", lines: ["IP · ARP · TCP / UDP", "apps: ping, nc, iperf3, curl…"], color: "#a78bfa" },
    link: "PCIe · DMA",
  },
  server: {
    fwd: { title: "NIC (Ethernet controller)", lines: ["MAC filter · checksum", "DMA to RAM"], color: "#38bdf8" },
    cpu: { title: "CPU — OS network stack", lines: ["IP · ARP · TCP / UDP", "services: DHCP / DNS / NTP / web…"], color: "#a78bfa" },
    link: "PCIe · DMA",
  },
};

export function Internals(props: {
  kind: Exclude<ChassisKind, "internet">;
  W: number;
  D: number;
  ports: PortView[];
  flow: PortFlow;
  beat: number;
  part?: PartId;
  onPart(p: PartId): void;
  cpuActive: boolean;
  cpu?: CpuView;
  mgmtActive: boolean;
  hasMgmt: boolean;
  mgmtId?: string;
  sel?: string;
  packet?: DevicePacket;
}) {
  const { kind, W, D, ports, flow, beat, sel, part, onPart } = props;
  const spec = CHIPS[kind];
  const host = kind === "pc" || kind === "server";
  const x0 = host ? W * 0.45 : 330;
  const x1 = W - 90;
  const px = (i: number) => (ports.length > 1 ? x0 + (i * (x1 - x0)) / (ports.length - 1) : (x0 + x1) / 2);
  const fwd = host ? { x: W * 0.5, y: D * 0.5, w: 200, h: 92 } : { x: W * 0.52, y: D * 0.42, w: kind === "router" ? 300 : 240, h: 116 };
  const cpuBox = { x: 100, y: 70, w: 230, h: 96 };
  const fx = fwd.x + fwd.w / 2;
  const trace = (i: number) => `M ${px(i)} ${D - 20} C ${px(i)} ${D - 90}, ${fx} ${fwd.y + fwd.h + 60}, ${fx} ${fwd.y + fwd.h}`;
  const pcie = `M ${fwd.x} ${fwd.y + 40} C ${fwd.x - 120} ${fwd.y + 40}, ${cpuBox.x + cpuBox.w + 80} ${cpuBox.y + 50}, ${cpuBox.x + cpuBox.w} ${cpuBox.y + 50}`;
  const macs = kind === "router" ? { x: x0 - 24, y: D - 104, w: x1 - x0 + 48 } : { x: fwd.x + 8, y: fwd.y + fwd.h - 22, w: fwd.w - 16 };
  const mgmtX = 215;
  const mgmtPath = `M ${mgmtX} ${D - 20} L ${mgmtX} ${cpuBox.y + cpuBox.h}`;
  const fans = kind === "pc" ? 1 : 4;
  const cpuStats = props.cpu ? `trapped ${props.cpu.totalTrapped} · policed ${props.cpu.totalPoliced}` : undefined;
  // Packet route inside the box, drawn in arrival order (port → chip → [PCIe → CPU]);
  // a departing packet runs it backwards.
  const pk = props.packet;
  const pi = pk ? ports.findIndex((p) => p.id === pk.ifaceId) : -1;
  const pkPath = !pk ? undefined : pi >= 0 ? trace(pi) + (pk.cpu && spec.cpu ? ` ${pcie}` : "") : pk.ifaceId === props.mgmtId && spec.cpu ? mgmtPath : undefined;
  return (
    <svg width={W} height={D} viewBox={`0 0 ${W} ${D}`} className="sw-pcb">
      <defs>
        <linearGradient id="pcb" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#0b3b2c" />
          <stop offset="1" stopColor="#06261c" />
        </linearGradient>
      </defs>
      <rect x="6" y="6" width={W - 12} height={D - 12} rx="6" fill="url(#pcb)" stroke="#1d5a45" />
      {Array.from({ length: fans }, (_, i) => (
        <g key={i} transform={`translate(${(host ? W * 0.62 : 380) + i * 92} 44)`}>
          <circle r="30" fill="#111418" stroke="#2c323b" />
          <g className="sw-fan">
            {[0, 72, 144, 216, 288].map((a) => (
              <path key={a} d="M0 0 C 8 -10, 22 -14, 26 -4 Z" fill="#3b4250" transform={`rotate(${a})`} />
            ))}
          </g>
          <text y="46" textAnchor="middle" className="sw-t">
            FAN {i + 1}
          </text>
        </g>
      ))}
      {Array.from({ length: kind === "pc" ? 1 : 2 }, (_, i) => (
        <g key={i}>
          <rect x={W - 150} y={20 + i * 70} width="120" height="58" rx="4" fill="#1a1d23" stroke="#3a414d" />
          <text x={W - 90} y={54 + i * 70} textAnchor="middle" className="sw-t">
            PSU {i + 1} · OK
          </text>
        </g>
      ))}
      {ports.map((p, i) => (
        <g key={p.id}>
          <path d={trace(i)} className={`sw-trace ${p.oper === "up" ? "up" : ""} ${sel === p.id ? "sel" : ""}`} />
          {flow.has(p.id) && (
            <circle r="4" className="sw-dot" key={beat}>
              <animateMotion dur="0.6s" repeatCount="1" fill="freeze" path={trace(i)} keyPoints={flow.get(p.id) === "in" ? "0;1" : "1;0"} keyTimes="0;1" />
            </circle>
          )}
          <rect x={px(i) - 13} y={D - 22} width="26" height="16" rx="2" fill={p.oper === "up" ? "#94a3b8" : "#4b5563"} />
          <text x={px(i)} y={D - 28} textAnchor="middle" className="sw-t">
            {kind === "switch" ? p.label : p.name}
          </text>
          <text x={px(i)} y={D - 40} textAnchor="middle" className="sw-t dim">
            {p.rate?.rxBps !== undefined ? fmtBps((p.rate.rxBps ?? 0) + (p.rate.txBps ?? 0)) : ""}
          </text>
        </g>
      ))}
      <Part id={host ? "mac" : "fwd"} label={spec.fwd.title} part={part} onPart={onPart}>
        <rect x={fwd.x} y={fwd.y} width={fwd.w} height={fwd.h} rx="6" fill="#1b1f27" stroke={spec.fwd.color} strokeWidth="1.5" />
        <text x={fx} y={fwd.y + 20} textAnchor="middle" className="sw-t big">
          {spec.fwd.title}
        </text>
        {spec.fwd.lines.map((l, i) => (
          <text key={i} x={fx} y={fwd.y + 40 + i * 16} textAnchor="middle" className="sw-t">
            {l}
          </text>
        ))}
      </Part>
      {!host && (
        <Part id="mac" label="MACs" part={part} onPart={onPart}>
          <rect x={macs.x} y={macs.y} width={macs.w} height="17" rx="2" fill="#0f2a3a" stroke="#38bdf8" strokeOpacity="0.6" />
          <text x={macs.x + macs.w / 2} y={macs.y + 12} textAnchor="middle" className="sw-t">
            MACs
          </text>
        </Part>
      )}
      <Part id="phy" label="PHYs" part={part} onPart={onPart}>
        <rect x={x0 - 24} y={D - 80} width={x1 - x0 + 48} height="17" rx="2" fill="#2a2138" stroke="#c084fc" strokeOpacity="0.7" />
        <text x={(x0 + x1) / 2} y={D - 68} textAnchor="middle" className="sw-t">
          PHYs
        </text>
      </Part>
      {spec.cpu && (
        <>
          <path d={pcie} className={`sw-trace pcie ${props.cpuActive ? "hot" : ""}`} />
          {props.cpuActive && (
            <circle r="4.5" className="sw-dot cpu">
              <animateMotion dur="0.7s" repeatCount="1" path={pcie} />
            </circle>
          )}
          <text x={host ? cpuBox.x + cpuBox.w / 2 : (fwd.x + cpuBox.x + cpuBox.w) / 2} y={host ? cpuBox.y + cpuBox.h + 68 : fwd.y + 18} textAnchor="middle" className="sw-t">
            {spec.link}
          </text>
          <Part id="cpu" label={spec.cpu.title} part={part} onPart={onPart}>
            <rect x={cpuBox.x} y={cpuBox.y} width={cpuBox.w} height={cpuBox.h} rx="6" fill="#1b1f27" stroke={spec.cpu.color} strokeWidth="1.5" />
            <text x={cpuBox.x + cpuBox.w / 2} y={cpuBox.y + 20} textAnchor="middle" className="sw-t big">
              {spec.cpu.title}
            </text>
            {[...spec.cpu.lines, ...(cpuStats ? [cpuStats] : [])].map((l, i) => (
              <text key={i} x={cpuBox.x + cpuBox.w / 2} y={cpuBox.y + 42 + i * 18} textAnchor="middle" className="sw-t">
                {l}
              </text>
            ))}
          </Part>
        </>
      )}
      <Part id="ram" label="Memory (RAM)" part={part} onPart={onPart}>
        <rect x={cpuBox.x} y={cpuBox.y + cpuBox.h + 18} width="102" height="44" rx="3" fill="#1b1f27" stroke="#475161" />
        {[0, 1, 2, 3].map((i) => (
          <rect key={i} x={cpuBox.x + 8 + i * 22} y={cpuBox.y + cpuBox.h + 24} width="18" height="12" rx="1" fill="#2f3743" />
        ))}
        <text x={cpuBox.x + 51} y={cpuBox.y + cpuBox.h + 54} textAnchor="middle" className="sw-t">
          RAM
        </text>
      </Part>
      {kind === "switch" && (
        <Part id="ssd" label="Storage (SSD)" part={part} onPart={onPart}>
          <rect x={cpuBox.x + 128} y={cpuBox.y + cpuBox.h + 18} width="102" height="44" rx="3" fill="#1b1f27" stroke="#475161" />
          <rect x={cpuBox.x + 136} y={cpuBox.y + cpuBox.h + 24} width="60" height="12" rx="1" fill="#2f3743" />
          <text x={cpuBox.x + 179} y={cpuBox.y + cpuBox.h + 54} textAnchor="middle" className="sw-t">
            SSD
          </text>
        </Part>
      )}
      {props.hasMgmt && spec.cpu && (
        <>
          <path d={mgmtPath} className={`sw-trace mgmt ${props.mgmtActive ? "hot" : ""}`} />
          {props.mgmtActive && (
            <circle r="4" className="sw-dot cpu">
              <animateMotion dur="0.6s" repeatCount="1" path={mgmtPath} />
            </circle>
          )}
          <Part id="mgmt" label="Management port" part={part} onPart={onPart}>
            <rect x={mgmtX - 13} y={D - 22} width="26" height="16" rx="2" fill="#94a3b8" />
            <text x={mgmtX} y={D - 28} textAnchor="middle" className="sw-t">
              eth0 (mgmt → CPU)
            </text>
          </Part>
        </>
      )}
      {pk && pkPath && <PacketOnPath hop={pk.hop} path={pkPath} forward={pk.dir === "in"} ms={pk.ms} animKey={pk.animKey} />}
    </svg>
  );
}

/** Inside the ISP handoff: optics → SoC → LAN, and the fiber out to the (simulated) internet. */
export function InternetInternals({ W, D, ports, flow, beat, packet }: { W: number; D: number; ports: PortView[]; flow: PortFlow; beat: number; packet?: DevicePacket }) {
  const busy = flow.size > 0;
  const soc = { x: W * 0.45, y: D * 0.55, w: 170, h: 60 };
  const optics = { x: 70, y: D * 0.55, w: 120, h: 60 };
  const px = (i: number) => (ports.length > 1 ? W * 0.55 + (i * W * 0.3) / (ports.length - 1) : W * 0.7);
  const lan = (i: number) => `M ${px(i)} ${D - 20} C ${px(i)} ${D - 70}, ${soc.x + soc.w / 2} ${soc.y + soc.h + 40}, ${soc.x + soc.w / 2} ${soc.y + soc.h}`;
  const fiber = `M ${optics.x + optics.w / 2} ${optics.y} C ${optics.x + 40} ${D * 0.25}, ${W * 0.4} ${D * 0.3}, ${W * 0.46} 108`; // ends at the cloud's lower edge
  const cloud = `M ${W * 0.38} 80 a 34 34 0 0 1 40 -40 a 46 46 0 0 1 84 -8 a 40 40 0 0 1 70 18 a 30 30 0 0 1 4 58 h -186 a 28 28 0 0 1 -12 -28 z`;
  return (
    <svg width={W} height={D} viewBox={`0 0 ${W} ${D}`} className="sw-pcb">
      <rect x="6" y="6" width={W - 12} height={D - 12} rx="10" fill="#0d2a3a" stroke="#1e4a63" />
      <path d={cloud} fill="#1e3a5f" stroke="#60a5fa" strokeWidth="1.5" />
      <text x={W * 0.56} y={78} textAnchor="middle" className="sw-t big">
        The internet (simulated)
      </text>
      <text x={W * 0.56} y={150} textAnchor="middle" className="sw-t">
        answers ping for every address routed here
      </text>
      <text x={W * 0.56} y={166} textAnchor="middle" className="sw-t">
        DNS (udp/53) · NTP (udp/123) · HTTP (tcp/80)
      </text>
      <path d={fiber} fill="none" stroke="#facc15" strokeWidth="3" strokeOpacity={busy ? 1 : 0.6} />
      {busy && (
        <circle r="4.5" className="sw-dot">
          <animateMotion dur="0.8s" repeatCount="1" path={fiber} />
        </circle>
      )}
      <text x={optics.x + 30} y={D * 0.33} className="sw-t">
        fiber to the ISP
      </text>
      <rect x={optics.x} y={optics.y} width={optics.w} height={optics.h} rx="6" fill="#1b1f27" stroke="#facc15" />
      <text x={optics.x + optics.w / 2} y={optics.y + 24} textAnchor="middle" className="sw-t big">
        PON optics
      </text>
      <text x={optics.x + optics.w / 2} y={optics.y + 42} textAnchor="middle" className="sw-t">
        light ⇄ electrical
      </text>
      <path d={`M ${optics.x + optics.w} ${optics.y + 30} L ${soc.x} ${soc.y + 30}`} className={`sw-trace pcie ${busy ? "hot" : ""}`} />
      <rect x={soc.x} y={soc.y} width={soc.w} height={soc.h} rx="6" fill="#1b1f27" stroke="#38bdf8" />
      <text x={soc.x + soc.w / 2} y={soc.y + 24} textAnchor="middle" className="sw-t big">
        ONT SoC
      </text>
      <text x={soc.x + soc.w / 2} y={soc.y + 42} textAnchor="middle" className="sw-t">
        GPON MAC · bridge to LAN
      </text>
      {ports.map((p, i) => (
        <g key={p.id}>
          <path d={lan(i)} className={`sw-trace ${p.oper === "up" ? "up" : ""}`} />
          {flow.has(p.id) && (
            <circle r="4" className="sw-dot" key={beat}>
              <animateMotion dur="0.6s" repeatCount="1" fill="freeze" path={lan(i)} keyPoints={flow.get(p.id) === "in" ? "0;1" : "1;0"} keyTimes="0;1" />
            </circle>
          )}
          <rect x={px(i) - 13} y={D - 22} width="26" height="16" rx="2" fill={p.oper === "up" ? "#94a3b8" : "#4b5563"} />
          <text x={px(i)} y={D - 28} textAnchor="middle" className="sw-t">
            {p.name}
          </text>
        </g>
      ))}
      {packet &&
        (() => {
          const i = ports.findIndex((p) => p.id === packet.ifaceId);
          if (i < 0) return null;
          // LAN port → SoC → optics → fiber → the internet (arrival order)
          const path = `${lan(i)} M ${soc.x} ${soc.y + 30} L ${optics.x + optics.w} ${optics.y + 30} ${fiber}`;
          return <PacketOnPath hop={packet.hop} path={path} forward={packet.dir === "in"} ms={packet.ms} animKey={packet.animKey} />;
        })()}
    </svg>
  );
}
