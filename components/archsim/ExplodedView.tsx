"use client";
/** Isometric exploded view: lid, heatsink, CPU module, mainboard, chassis and rear modules lifted apart. */
import { useRef } from "react";
import { PORT_NAMES, resolveNode } from "@/lib/archsim/catalog";
import { useArch, useStep } from "@/lib/archsim/store";
import { FLOW_COLOR } from "./theme";
import { ZoomControls, useZoomPan } from "./zoom";

const S = 0.6;
const OX = 470;
const OY = 300;
const iso = (x: number, y: number, z: number) => ({ X: OX + (x - y) * 0.866 * S, Y: OY + (x + y) * 0.5 * S - z });
const mat = (z: number, dx = 0, dy = 0) => `matrix(${0.866 * S} ${0.5 * S} ${-0.866 * S} ${0.5 * S} ${OX + (dx - dy) * 0.866 * S} ${OY + (dx + dy) * 0.5 * S - z})`;

export function ExplodedView() {
  const wrap = useRef<HTMLDivElement>(null);
  const { vb, svgRef, handlers, moved, zoomIn, zoomOut, fit } = useZoomPan({ x: 0, y: 0, w: 1180, h: 1080 });
  const select = useArch((s) => s.select);
  const selected = useArch((s) => s.selected);
  const v = useArch((s) => s.sim.vendor);
  const step = useStep();
  const color = step ? FLOW_COLOR[step.kind] : "#22d3ee";
  const active = new Set([...(step?.nodes ?? []), ...(step?.extra ?? [])].map((n) => resolveNode(n, "hardware")));
  const st = (id: string, base: string) => (active.has(id) ? color : selected === id ? "#ffffff" : base);
  const sw = (id: string) => (active.has(id) ? 5 : selected === id ? 4 : 2);
  const click = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!moved.current) select(id);
  };

  const label = (x: number, y: number, z: number, text: string, side: "l" | "r", id?: string) => {
    const p = iso(x, y, z);
    const tx = side === "l" ? 40 : 1140;
    return (
      <g key={text} onClick={id ? click(id) : undefined} className={id ? "cursor-pointer" : undefined}>
        <line x1={p.X} y1={p.Y} x2={tx + (side === "l" ? 150 : -150)} y2={p.Y} stroke="#475569" strokeDasharray="3 3" />
        <circle cx={p.X} cy={p.Y} r={3} fill="#94a3b8" />
        <text x={tx} y={p.Y - 4} fontSize={16} fill="#e2e8f0" textAnchor={side === "l" ? "start" : "end"}>
          {text}
        </text>
      </g>
    );
  };

  return (
    <div ref={wrap} className="relative h-full w-full overflow-hidden bg-[#070a0f]">
      <svg ref={svgRef} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} className="h-full w-full cursor-grab touch-none select-none" preserveAspectRatio="xMidYMid meet" {...handlers} role="img" aria-label="Exploded hardware view">
        <text x={20} y={30} fontSize={16} fontWeight={700} fill="#f8fafc">
          Exploded view — 1RU 32 × 100G switch
        </text>
        <text x={20} y={50} fontSize={11} fill="#94a3b8">
          Click a part for details. Rear modules (PSUs, fans) are pulled out backwards; the lid, heatsink and CPU module are lifted.
        </text>

        {/* chassis base tray */}
        <g transform={mat(0)}>
          <rect x={0} y={0} width={1000} height={660} fill="#161a20" stroke="#4b5563" strokeWidth={3} />
          <rect x={0} y={620} width={1000} height={40} fill="#0d1117" stroke="#30363d" strokeWidth={2} />
        </g>
        {/* rear modules pulled out */}
        <g transform={mat(40, 0, -260)}>
          <g onClick={click("psu1")} className="cursor-pointer">
            <rect x={20} y={20} width={170} height={200} fill="#20252d" stroke={st("psu1", "#64748b")} strokeWidth={sw("psu1")} />
            <rect x={35} y={35} width={140} height={120} fill="#0a0c10" />
          </g>
          <g onClick={click("fans")} className="cursor-pointer">
            {[0, 1, 2, 3, 4].map((i) => (
              <g key={i}>
                <rect x={240 + i * 105} y={40} width={95} height={140} fill="#171b21" stroke={st("fans", "#64748b")} strokeWidth={sw("fans")} />
                <circle cx={287 + i * 105} cy={110} r={38} fill="#0a0c10" stroke="#3b4352" strokeWidth={2} />
              </g>
            ))}
          </g>
          <g onClick={click("psu2")} className="cursor-pointer">
            <rect x={810} y={20} width={170} height={200} fill="#20252d" stroke={st("psu2", "#64748b")} strokeWidth={sw("psu2")} />
            <rect x={825} y={35} width={140} height={120} fill="#0a0c10" />
          </g>
        </g>
        {/* mainboard */}
        <g transform={mat(90)}>
          <rect x={20} y={10} width={960} height={600} fill="#0c3b2a" stroke="#14532d" strokeWidth={3} />
          <g onClick={click("asic")} className="cursor-pointer">
            <rect x={560} y={140} width={260} height={260} fill="#1a1d23" stroke="#b08d57" strokeWidth={3} />
            <rect x={590} y={170} width={200} height={200} fill="#4b5563" stroke={st("asic", "#9ca3af")} strokeWidth={sw("asic")} />
          </g>
          <g onClick={click("phy")} className="cursor-pointer">
            {Array.from({ length: 8 }).map((_, k) => (
              <rect key={k} x={120 + k * 105} y={470} width={70} height={40} fill="#111317" stroke={st("phy", "#4b5563")} strokeWidth={sw("phy")} />
            ))}
          </g>
          <g onClick={click("vrm")} className="cursor-pointer">
            <rect x={860} y={180} width={100} height={140} fill="#111317" stroke={st("vrm", "#71717a")} strokeWidth={sw("vrm")} />
          </g>
          {["bmc", "cpld"].map((id, k) => (
            <g key={id} onClick={click(id)} className="cursor-pointer">
              <rect x={430} y={40 + k * 90} width={90} height={60} fill="#111317" stroke={st(id, "#64748b")} strokeWidth={sw(id)} />
            </g>
          ))}
          {PORT_NAMES.map((p, i) => (
            <rect key={p} onClick={click(`port:${p}`)} className="cursor-pointer" x={150 + Math.floor(i / 2) * 52} y={560 + (i % 2) * 26} width={46} height={22} fill="#9ca3af" stroke={st(`port:${p}`, "#374151")} strokeWidth={active.has(`port:${p}`) ? 4 : 1} />
          ))}
          <g onClick={click("mgmt")} className="cursor-pointer">
            <rect x={40} y={560} width={70} height={46} fill="#1f2937" stroke={st("mgmt", "#64748b")} strokeWidth={sw("mgmt")} />
          </g>
        </g>
        {/* CPU module lifted */}
        <g transform={mat(230, 40, 30)}>
          <rect x={0} y={0} width={360} height={290} fill="#0a3324" stroke="#1f6f4f" strokeWidth={3} />
          <g onClick={click("cpu")} className="cursor-pointer">
            <rect x={30} y={60} width={130} height={120} fill="#4b5563" stroke={st("cpu", "#9ca3af")} strokeWidth={sw("cpu")} />
          </g>
          <g onClick={click("ram")} className="cursor-pointer">
            <rect x={190} y={30} width={150} height={34} fill="#14532d" stroke={st("ram", "#64748b")} strokeWidth={sw("ram")} />
            <rect x={190} y={74} width={150} height={34} fill="#14532d" stroke={st("ram", "#64748b")} strokeWidth={sw("ram")} />
          </g>
          <g onClick={click("ssd")} className="cursor-pointer">
            <rect x={150} y={210} width={190} height={60} fill="#1e293b" stroke={st("ssd", "#64748b")} strokeWidth={sw("ssd")} />
          </g>
          <g onClick={click("bios")} className="cursor-pointer">
            <rect x={30} y={215} width={80} height={46} fill="#111317" stroke={st("bios", "#d97706")} strokeWidth={sw("bios")} />
          </g>
        </g>
        {/* heatsink lifted over the ASIC */}
        <g transform={mat(330, 560, 140)} onClick={click("asic")} className="cursor-pointer">
          <rect x={0} y={0} width={260} height={260} fill="#9aa4b1" opacity={0.35} stroke={st("asic", "#cbd5e1")} strokeWidth={sw("asic")} />
          {Array.from({ length: 13 }).map((_, k) => (
            <rect key={k} x={8 + k * 19.5} y={0} width={6} height={260} fill="#cbd5e1" opacity={0.5} />
          ))}
        </g>
        {/* lid */}
        <g transform={mat(470)}>
          <rect x={0} y={0} width={1000} height={660} fill="#2a313b" opacity={0.28} stroke="#64748b" strokeWidth={3} strokeDasharray="10 6" />
        </g>

        {label(0, 0, 470, "Top cover (lid)", "l")}
        {label(820, 270, 330, "ASIC heatsink", "r", "asic")}
        {label(40, 100, 230, `CPU module — ${v.cpuShort}`, "l", "cpu")}
        {label(400, 270, 230, "DDR4 · SSD (GRUB/ONIE/SONiC) · BIOS", "r", "ssd")}
        {label(690, 270, 90, `Mainboard — ${v.asicShort} ASIC`, "r", "asic")}
        {label(150, 490, 90, "PHY / retimers", "l", "phy")}
        {label(500, 580, 90, "32 × QSFP28 cages (front)", "r", "port:Ethernet0")}
        {label(475, 70, 90, "BMC · CPLD", "l", "bmc")}
        {label(100, -200, 40, "PSU 1 (hot-swap)", "l", "psu1")}
        {label(900, -200, 40, "PSU 2 (hot-swap)", "r", "psu2")}
        {label(500, -150, 40, "Fan tray (5 × hot-swap)", "r", "fans")}
        {label(1000, 660, 0, "Chassis tray + front panel", "r")}
      </svg>
      <ZoomControls zoomIn={zoomIn} zoomOut={zoomOut} fit={fit} fullscreenTarget={wrap} />
    </div>
  );
}
