"use client";
/**
 * Top-down switch: chassis, PSUs, fans, mainboard (CPU module, BMC, CPLD, ASIC,
 * SerDes, PHYs, front-panel cages) and — in the same coordinate space — the
 * SONiC software stack. The hardware / software / combined views are viewBox
 * crops; the current step's path is animated as a coloured token.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { CABLED, COMP, COMPONENTS, Comp, LINKS, PORT_NAMES, SW_FRAMES, VIEWBOX, center, compName, portRect, resolveNode } from "@/lib/archsim/catalog";
import { useArch, useSnapshot, useStep } from "@/lib/archsim/store";
import { FLOW_COLOR, KIND_STYLE } from "./theme";
import { Box, ZoomControls, useZoomPan } from "./zoom";

type BoardMode = "combined" | "hardware" | "software";

const LINK_COLOR: Record<string, string> = { pcie: "#60a5fa", power: "#f87171", ddr: "#c084fc", i2c: "#fbbf24", serdes: "#b08d57", storage: "#94a3b8", spi: "#fb923c", eth: "#22d3ee", uart: "#a3a3a3", lpc: "#fbbf24" };

function pointAt(pts: { x: number; y: number }[], t: number) {
  if (pts.length === 1) return pts[0];
  const segs = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i].x, p.y - pts[i].y));
  const total = segs.reduce((a, b) => a + b, 0) || 1;
  let d = t * total;
  for (let i = 0; i < segs.length; i++) {
    if (d <= segs[i] || i === segs.length - 1) {
      const f = segs[i] ? Math.min(1, d / segs[i]) : 1;
      return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f };
    }
    d -= segs[i];
  }
  return pts[pts.length - 1];
}

/** Only this subscribes to the 60 fps progress, so the board itself re-renders once per step. */
export function FlowToken({ pts, color, filter = "url(#glow)" }: { pts: { x: number; y: number }[]; color: string; filter?: string }) {
  const progress = useArch((s) => s.progress);
  if (!pts.length) return null;
  const ease = progress < 0.5 ? 2 * progress * progress : 1 - Math.pow(-2 * progress + 2, 2) / 2;
  const tok = pointAt(pts, ease);
  const single = pts.length === 1;
  return (
    <g filter={filter} pointerEvents="none">
      <circle cx={tok.x} cy={tok.y} r={single ? 14 + 10 * Math.sin(progress * Math.PI) : 11} fill={color} opacity={single ? 0.35 : 0.9} />
      <circle cx={tok.x} cy={tok.y} r={4.5} fill="#fff" />
    </g>
  );
}

const fmtRate = (pps: number) => (pps >= 1e6 ? `${(pps / 1e6).toFixed(1)}M` : pps >= 1e3 ? `${(pps / 1e3).toFixed(0)}k` : String(pps));

/** Continuous streams: one animated dashed path per running stream (aggregated, not per packet). */
export function TrafficOverlay({ mode }: { mode: BoardMode }) {
  const traffic = useArch((s) => s.traffic);
  const streams = useArch((s) => s.streams);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const live = Object.entries(traffic).filter(([id, t]) => streams[id]?.running && now - t.ts < 3500);
  return (
    <g pointerEvents="none">
      {live.map(([id, t], i) => {
        const pts = t.batch.nodes.map((n) => resolveNode(n, mode)).filter((n, k, a) => COMP[n] && n !== a[k - 1]).map(center);
        if (pts.length < 2) return null;
        const c = FLOW_COLOR[t.kind];
        const off = (i % 4) * 4;
        const lbl = pts[0];
        const extra = t.batch.extra.slice(1).map((p) => center(p));
        return (
          <g key={id}>
            <polyline points={pts.map((p) => `${p.x + off},${p.y + off}`).join(" ")} fill="none" stroke={c} strokeWidth={4} className="flow-dash" opacity={0.9} />
            {extra.map((p, k) => (
              <line key={k} x1={center("asic").x + off} y1={center("asic").y + off} x2={p.x} y2={p.y} stroke={c} strokeWidth={2} className="flow-dash" opacity={0.6} />
            ))}
            <rect x={lbl.x - 70} y={lbl.y + 26 + i * 20} width={140} height={17} rx={4} fill="#020617" stroke={c} opacity={0.92} />
            <text x={lbl.x} y={lbl.y + 38 + i * 20} textAnchor="middle" fontSize={10} fill={c}>
              {id} · {fmtRate(streams[id].pps)} pps · {t.batch.decision}
            </text>
          </g>
        );
      })}
    </g>
  );
}

export function BoardView({ mode, focus }: { mode: BoardMode; focus?: Box }) {
  const wrap = useRef<HTMLDivElement>(null);
  const vbInit = focus ?? VIEWBOX[mode];
  const { vb, svgRef, handlers, moved, zoomIn, zoomOut, fit } = useZoomPan(vbInit);
  const step = useStep();
  const selected = useArch((s) => s.selected);
  const select = useArch((s) => s.select);
  const snap = useSnapshot();
  const v = useArch((s) => s.vendor);

  const color = step ? FLOW_COLOR[step.kind] : "#22d3ee";
  const { path, active } = useMemo(() => {
    if (!step) return { path: [] as string[], active: new Set<string>() };
    const resolved = step.nodes.map((n) => resolveNode(n, mode)).filter((n, i, a) => COMP[n] && n !== a[i - 1]);
    return { path: resolved, active: new Set([...resolved, ...(step.extra ?? []).map((n) => resolveNode(n, mode))]) };
  }, [step, mode]);

  const pts = path.map(center);

  const click = (id: string) => () => {
    if (!moved.current) select(id);
  };
  const stroke = (c: Comp) => (active.has(c.id) ? color : selected === c.id ? "#e6edf3" : KIND_STYLE[c.kind].stroke);
  const glow = (id: string) => (active.has(id) ? "url(#glow)" : undefined);
  const sw = (id: string) => (active.has(id) ? 3 : selected === id ? 2.2 : 1.2);

  const hwPort = (p: string) => snap.dbs.HW_PORT[p];
  const asicStages = step?.asic?.map((a) => v.stageLabels[a] ?? a) ?? [];

  return (
    <div ref={wrap} className="relative h-full w-full overflow-hidden bg-[#070a0f]">
      <svg ref={svgRef} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} className="h-full w-full cursor-grab touch-none select-none active:cursor-grabbing" preserveAspectRatio="xMidYMid meet" {...handlers} role="img" aria-label="Switch motherboard and SONiC software stack">
        <defs>
          <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="4" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <linearGradient id="metal" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#252b35" />
            <stop offset="1" stopColor="#15191f" />
          </linearGradient>
          <linearGradient id="cage" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#a8b0bb" />
            <stop offset="1" stopColor="#5b6470" />
          </linearGradient>
          <linearGradient id="die" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#4b5563" />
            <stop offset="1" stopColor="#1f2937" />
          </linearGradient>
          <pattern id="pcb" width="24" height="24" patternUnits="userSpaceOnUse">
            <rect width="24" height="24" fill="#0c3b2a" />
            <path d="M0 12h24M12 0v24" stroke="#11573c" strokeWidth="0.6" />
            <circle cx="12" cy="12" r="1.2" fill="#1a6b4a" />
          </pattern>
          <pattern id="grill" width="8" height="8" patternUnits="userSpaceOnUse">
            <circle cx="4" cy="4" r="2.2" fill="#0a0c10" />
          </pattern>
          <pattern id="fins" width="10" height="10" patternUnits="userSpaceOnUse">
            <rect width="10" height="10" fill="transparent" />
            <rect width="4" height="10" fill="#9aa4b1" opacity="0.18" />
          </pattern>
          <pattern id="hatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="10" height="10" fill="#141a24" />
            <rect width="4" height="10" fill="#1f2937" />
          </pattern>
        </defs>

        {/* ===================================================== HARDWARE */}
        <rect x={20} y={20} width={1020} height={960} rx={14} fill="url(#metal)" stroke="#3b4352" strokeWidth={2} />
        <text x={530} y={16} textAnchor="middle" fontSize={11} fill="#6b7280" letterSpacing={3}>
          REAR (airflow) — TOP-DOWN VIEW, LID REMOVED
        </text>
        <text x={530} y={995} textAnchor="middle" fontSize={11} fill="#6b7280" letterSpacing={3}>
          FRONT PANEL
        </text>

        {/* PCB */}
        <rect x={40} y={205} width={980} height={630} rx={6} fill="url(#pcb)" stroke="#14532d" strokeWidth={2} />
        {[
          [52, 217],
          [1008, 217],
          [52, 823],
          [1008, 823],
        ].map(([x, y]) => (
          <circle key={`${x}${y}`} cx={x} cy={y} r={6} fill="#0a0c10" stroke="#b08d57" strokeWidth={2} />
        ))}
        <rect x={60} y={228} width={362} height={292} rx={6} fill="#0a3324" stroke="#1f6f4f" strokeDasharray="5 4" />
        <text x={70} y={243} fontSize={10} fill="#6ee7b7" opacity={0.7}>
          COM-Express CPU module
        </text>

        {/* SerDes → PHY → cage traces */}
        {PORT_NAMES.map((p, i) => {
          const r = portRect(i);
          const sx = 606 + (i + 0.5) * (218 / 32);
          const phyX = 240 + Math.floor(i / 4) * 97 + 40;
          const on = active.has(`port:${p}`);
          return <polyline key={p} points={`${sx},600 ${sx},640 ${phyX},${680} ${phyX},${730} ${r.x + r.w / 2},${790} ${r.x + r.w / 2},${r.y}`} fill="none" stroke={on ? color : "#b08d57"} strokeWidth={on ? 2.4 : 0.9} opacity={on ? 1 : 0.45} />;
        })}

        {/* board-level links */}
        {LINKS.filter((l) => l.kind !== "serdes").map((l) => {
          const a = center(l.a);
          const b = center(l.b);
          const on = active.has(l.a) && active.has(l.b);
          const d = `M${a.x},${a.y} L${b.x},${a.y} L${b.x},${b.y}`;
          return (
            <g key={`${l.a}-${l.b}`}>
              <path d={d} fill="none" stroke={on ? color : LINK_COLOR[l.kind]} strokeWidth={on ? 3 : l.kind === "pcie" ? 2.4 : 1.4} strokeDasharray={l.kind === "i2c" || l.kind === "lpc" ? "4 3" : undefined} opacity={on ? 1 : 0.55} />
              {l.kind === "pcie" && l.a === "cpu" && (
                <text x={(a.x + b.x) / 2} y={a.y - 4} fontSize={9} fill="#93c5fd">
                  {l.label}
                </text>
              )}
            </g>
          );
        })}

        {/* PSUs */}
        {(["psu1", "psu2"] as const).map((id) => {
          const c = COMP[id];
          return (
            <g key={id} onClick={click(id)} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={6} fill="#20252d" stroke={stroke(c)} strokeWidth={sw(id)} filter={glow(id)} />
              <rect x={c.x + 10} y={c.y + 10} width={c.w - 20} height={c.h - 52} fill="url(#grill)" />
              <rect x={id === "psu1" ? c.x + 12 : c.x + c.w - 50} y={c.y + c.h - 34} width={38} height={22} rx={3} fill="#0f1115" stroke="#4b5563" />
              <circle cx={id === "psu1" ? c.x + c.w - 18 : c.x + 18} cy={c.y + c.h - 22} r={5} fill={snap.dbs.STATE_DB[`PSU_INFO|${id === "psu1" ? "PSU 1" : "PSU 2"}`]?.status === "true" ? "#22c55e" : "#f59e0b"} />
              <text x={c.x + c.w / 2} y={c.y + c.h - 18} textAnchor="middle" fontSize={11} fill="#cbd5e1">
                {c.name} · 1100 W
              </text>
            </g>
          );
        })}

        {/* Fans */}
        <g onClick={click("fans")} className="cursor-pointer">
          <rect x={230} y={40} width={600} height={110} rx={6} fill="#171b21" stroke={stroke(COMP.fans)} strokeWidth={sw("fans")} filter={glow("fans")} />
          {[0, 1, 2, 3, 4].map((i) => {
            const cx = 290 + i * 120;
            return (
              <g key={i}>
                <rect x={cx - 52} y={47} width={104} height={96} rx={6} fill="#0f1216" stroke="#2d3440" />
                <circle cx={cx} cy={95} r={42} fill="#0a0c10" stroke="#3b4352" />
                <g className="animate-spin" style={{ transformBox: "fill-box", transformOrigin: "center", animationDuration: "0.9s" }}>
                  {[0, 72, 144, 216, 288].map((a) => (
                    <path key={a} d={`M${cx},95 q 14,-30 34,-22 q -10,14 -34,22`} fill="#475569" transform={`rotate(${a} ${cx} 95)`} />
                  ))}
                  <circle cx={cx} cy={95} r={9} fill="#64748b" />
                </g>
              </g>
            );
          })}
          <text x={530} y={165} textAnchor="middle" fontSize={10} fill="#94a3b8">
            Fan tray · 5 × hot-swap (PWM via CPLD) · {snap.dbs.STATE_DB["FAN_INFO|fan1"]?.speed ?? "—"}% duty
          </text>
        </g>

        {/* "software runs on the CPU" connector */}
        {mode === "combined" && (
          <g opacity={0.8}>
            <path d="M240,228 L240,196 L1060,196 L1060,60 L1078,60" fill="none" stroke="#3b82f6" strokeWidth={1.5} strokeDasharray="6 4" />
            <text x={620} y={192} fontSize={10} fill="#93c5fd">
              all SONiC software runs on the CPU ⟶
            </text>
          </g>
        )}

        {/* Generic chips */}
        {["bmc", "cpld", "eeprom", "i2c", "sensors", "bios", "pcie"].map((id) => {
          const c = COMP[id];
          const st = KIND_STYLE[c.kind];
          return (
            <g key={id} onClick={click(id)} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={4} fill={id === "pcie" ? "#0b1c33" : "#111317"} stroke={stroke(c)} strokeWidth={sw(id)} filter={glow(id)} />
              {id !== "pcie" &&
                Array.from({ length: Math.floor(c.w / 12) }).map((_, k) => (
                  <g key={k}>
                    <rect x={c.x + 6 + k * 12} y={c.y - 3} width={5} height={3} fill="#b08d57" />
                    <rect x={c.x + 6 + k * 12} y={c.y + c.h} width={5} height={3} fill="#b08d57" />
                  </g>
                ))}
              <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 4} textAnchor="middle" fontSize={11} fill={st.text}>
                {c.name}
              </text>
            </g>
          );
        })}
        {/* sensor dots */}
        {[
          [720, 318],
          [150, 292],
          [540, 820],
          [530, 212],
        ].map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={4} fill="#f87171" stroke="#7f1d1d" onClick={click("sensors")} className="cursor-pointer" />
        ))}

        {/* CPU */}
        {(() => {
          const c = COMP.cpu;
          return (
            <g onClick={click("cpu")} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={4} fill="#14532d" stroke={stroke(c)} strokeWidth={sw("cpu")} filter={glow("cpu")} />
              <rect x={c.x + 14} y={c.y + 14} width={c.w - 28} height={c.h - 28} rx={3} fill="url(#die)" stroke="#9ca3af" />
              <text x={c.x + c.w / 2} y={c.y + c.h / 2 - 6} textAnchor="middle" fontSize={12} fontWeight={700} fill="#f8fafc">
                CPU
              </text>
              <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 10} textAnchor="middle" fontSize={8.5} fill="#cbd5e1">
                {v.cpuShort}
              </text>
              <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 22} textAnchor="middle" fontSize={8.5} fill="#94a3b8">
                {v.arch}
              </text>
            </g>
          );
        })()}

        {/* RAM */}
        {(() => {
          const c = COMP.ram;
          return (
            <g onClick={click("ram")} className="cursor-pointer">
              {[0, 1].map((k) => (
                <g key={k}>
                  <rect x={c.x} y={c.y + k * 40} width={c.w} height={32} rx={2} fill="#14532d" stroke={stroke(c)} strokeWidth={sw("ram")} filter={glow("ram")} />
                  {Array.from({ length: 8 }).map((_, j) => (
                    <rect key={j} x={c.x + 6 + j * 20} y={c.y + k * 40 + 6} width={15} height={16} fill="#0a0a0a" />
                  ))}
                  <rect x={c.x + 4} y={c.y + k * 40 + 26} width={c.w - 8} height={4} fill="#d4a94f" opacity={0.7} />
                </g>
              ))}
              <text x={c.x + c.w / 2} y={c.y - 4} textAnchor="middle" fontSize={9} fill="#d1fae5">
                DDR4 SO-DIMM × 2
              </text>
            </g>
          );
        })()}

        {/* SSD with partitions */}
        {(() => {
          const c = COMP.ssd;
          return (
            <g>
              <g onClick={click("ssd")} className="cursor-pointer">
                <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={3} fill="#1e293b" stroke={stroke(c)} strokeWidth={sw("ssd")} filter={glow("ssd")} />
                <text x={c.x + 8} y={c.y + 16} fontSize={10} fill="#cbd5e1">
                  M.2 SSD (GPT)
                </text>
              </g>
              {(["grub", "onie", "sonic_os"] as const).map((id) => {
                const p = COMP[id];
                return (
                  <g key={id} onClick={click(id)} className="cursor-pointer">
                    <rect x={p.x} y={p.y} width={p.w} height={p.h} rx={3} fill={KIND_STYLE.fw.fill} stroke={stroke(p)} strokeWidth={sw(id)} filter={glow(id)} />
                    <text x={p.x + p.w / 2} y={p.y + p.h / 2 + 4} textAnchor="middle" fontSize={10} fill={KIND_STYLE.fw.text}>
                      {id === "sonic_os" ? "SONiC" : p.name}
                    </text>
                  </g>
                );
              })}
            </g>
          );
        })()}

        {/* VRMs */}
        {(() => {
          const c = COMP.vrm;
          return (
            <g onClick={click("vrm")} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={4} fill="#111317" stroke={stroke(c)} strokeWidth={sw("vrm")} filter={glow("vrm")} />
              {Array.from({ length: 6 }).map((_, k) => (
                <rect key={k} x={c.x + 8 + (k % 3) * 36} y={c.y + 8 + Math.floor(k / 3) * 30} width={28} height={24} rx={3} fill="#3f3f46" stroke="#71717a" />
              ))}
              <text x={c.x + c.w / 2} y={c.y + c.h + 13} textAnchor="middle" fontSize={9} fill="#cbd5e1">
                VRM / PoL
              </text>
            </g>
          );
        })()}

        {/* ASIC package + heatsink + MAC/PCS + SerDes */}
        {(() => {
          const c = COMP.asic;
          return (
            <g>
              <rect x={585} y={315} width={260} height={300} rx={8} fill="#1a1d23" stroke="#b08d57" strokeWidth={2} />
              <g onClick={click("asic")} className="cursor-pointer">
                <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={4} fill="url(#die)" stroke={stroke(c)} strokeWidth={sw("asic")} filter={glow("asic")} />
                <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={4} fill="url(#fins)" />
                <text x={c.x + c.w / 2} y={c.y + 34} textAnchor="middle" fontSize={15} fontWeight={700} fill="#f8fafc">
                  {v.id === "broadcom" ? "BROADCOM" : "MARVELL"}
                </text>
                <text x={c.x + c.w / 2} y={c.y + 52} textAnchor="middle" fontSize={11} fill="#e2e8f0">
                  {v.asicShort} switching ASIC
                </text>
                <text x={c.x + c.w / 2} y={c.y + 68} textAnchor="middle" fontSize={9} fill="#94a3b8">
                  12.8 Tb/s · 256 × 50G SerDes
                </text>
                {asicStages.length > 0 && active.has("asic") && (
                  <g>
                    <rect x={c.x + 10} y={c.y + 82} width={c.w - 20} height={18 + asicStages.length * 14} rx={4} fill="#020617" opacity={0.85} stroke={color} />
                    <text x={c.x + 18} y={c.y + 96} fontSize={9} fill={color}>
                      pipeline stage:
                    </text>
                    {asicStages.map((s, k) => (
                      <text key={s} x={c.x + 18} y={c.y + 110 + k * 14} fontSize={10} fill="#f8fafc">
                        ▶ {s}
                      </text>
                    ))}
                  </g>
                )}
              </g>
              {(["macpcs", "serdes"] as const).map((id) => {
                const b = COMP[id];
                return (
                  <g key={id} onClick={click(id)} className="cursor-pointer">
                    <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={3} fill={id === "serdes" ? "#3b2f1a" : "#1e293b"} stroke={stroke(b)} strokeWidth={sw(id)} filter={glow(id)} />
                    <text x={b.x + b.w / 2} y={b.y + b.h / 2 + 4} textAnchor="middle" fontSize={10.5} fill="#e5e7eb">
                      {b.name}
                    </text>
                  </g>
                );
              })}
            </g>
          );
        })()}

        {/* PHY / retimers */}
        <g onClick={click("phy")} className="cursor-pointer">
          <rect x={220} y={680} width={800} height={50} rx={4} fill="transparent" stroke={stroke(COMP.phy)} strokeWidth={sw("phy")} strokeDasharray="5 4" filter={glow("phy")} />
          {Array.from({ length: 8 }).map((_, k) => (
            <g key={k}>
              <rect x={248 + k * 97} y={688} width={64} height={34} rx={3} fill="#111317" stroke="#4b5563" />
              <text x={280 + k * 97} y={709} textAnchor="middle" fontSize={8.5} fill="#cbd5e1">
                RETIMER {k}
              </text>
            </g>
          ))}
          <text x={226} y={744} fontSize={9} fill="#94a3b8">
            PHY / retimers / gearbox (signal integrity on long traces)
          </text>
        </g>

        {/* Front panel */}
        <rect x={30} y={838} width={1000} height={128} rx={6} fill="#0d1117" stroke="#30363d" />
        {PORT_NAMES.map((p, i) => {
          const r = portRect(i);
          const id = `port:${p}`;
          const hw = hwPort(p);
          const up = hw?.oper === "up";
          const on = active.has(id);
          const ledColor = on ? color : up ? "#22c55e" : hw?.admin === "down" ? "#f59e0b" : "#1f2937";
          return (
            <g key={p} onClick={click(id)} className="cursor-pointer">
              <title>{`${p} — ${up ? "link up" : CABLED.has(p) ? "admin down" : "no transceiver"}`}</title>
              <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={2} fill="url(#cage)" stroke={on ? color : selected === id ? "#e6edf3" : "#2d333b"} strokeWidth={on ? 3 : selected === id ? 2 : 1} filter={glow(id)} />
              <rect x={r.x + 5} y={r.y + 8} width={r.w - 10} height={r.h - 16} rx={1} fill="#05070a" />
              {CABLED.has(p) && <rect x={r.x + 9} y={r.y + 12} width={r.w - 18} height={r.h - 24} rx={1} fill={p === "Ethernet120" || p === "Ethernet124" ? "#111827" : "#1d4ed8"} opacity={0.9} />}
              <rect x={r.x + r.w / 2 - 6} y={i % 2 === 0 ? r.y - 6 : r.y + r.h + 2} width={12} height={4} rx={1} fill={ledColor} filter={up || on ? "url(#glow)" : undefined} />
              <text x={r.x + r.w / 2} y={i % 2 === 0 ? r.y - 9 : r.y + r.h + 15} textAnchor="middle" fontSize={8} fill="#6b7280">
                {i + 1}
              </text>
            </g>
          );
        })}
        {(["mgmt", "console", "usb"] as const).map((id) => {
          const c = COMP[id];
          return (
            <g key={id} onClick={click(id)} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={3} fill="#1f2937" stroke={stroke(c)} strokeWidth={sw(id)} filter={glow(id)} />
              <rect x={c.x + 10} y={c.y + 10} width={c.w - 20} height={c.h - 18} fill="#05070a" />
              <text x={c.x + c.w / 2} y={c.y + c.h - 4} textAnchor="middle" fontSize={8} fill="#cbd5e1">
                {id === "mgmt" ? "MGMT" : id === "console" ? "CON" : "USB"}
              </text>
            </g>
          );
        })}
        <text x={200} y={846} fontSize={8} fill="#6b7280">
          32 × QSFP28 100G (Ethernet0 … Ethernet124)
        </text>

        {/* ===================================================== SOFTWARE */}
        <rect x={1075} y={20} width={620} height={800} rx={14} fill="#0b1220" stroke="#23314d" strokeWidth={2} />
        <text x={1090} y={34} fontSize={11} fill="#93c5fd" letterSpacing={1}>
          SONiC NOS — Debian Linux + Docker containers (software, on the CPU)
        </text>
        {SW_FRAMES.map((f) => (
          <g key={f.label}>
            <rect x={f.x} y={f.y} width={f.w} height={f.h} rx={8} fill="#0e1a30" stroke="#1e3a5f" strokeDasharray="4 3" />
            <text x={f.x + 8} y={f.y + 12} fontSize={9} fill="#64748b">
              {f.label}
            </text>
          </g>
        ))}
        {COMPONENTS.filter((c) => (c.kind === "sw" || c.kind === "db") && c.x >= 1075).map((c) => {
          const st = KIND_STYLE[c.kind];
          return (
            <g key={c.id} onClick={click(c.id)} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={6} fill={st.fill} stroke={stroke(c)} strokeWidth={sw(c.id)} filter={glow(c.id)} />
              <text x={c.x + c.w / 2} y={c.y + c.h / 2 + 4} textAnchor="middle" fontSize={c.h < 30 ? 10.5 : 11.5} fill={st.text}>
                {compName(c.id, v)}
              </text>
            </g>
          );
        })}
        {(() => {
          const c = COMP.hw_proxy;
          return (
            <g onClick={click("hw_proxy")} className="cursor-pointer">
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={6} fill="url(#hatch)" stroke={stroke(c)} strokeWidth={sw("hw_proxy")} filter={glow("hw_proxy")} />
              <text x={c.x + c.w / 2} y={c.y + 20} textAnchor="middle" fontSize={11} fill="#e2e8f0">
                ═══ HARDWARE BOUNDARY: PCIe (ASIC) · I2C / CPLD (platform) ═══
              </text>
              <text x={c.x + c.w / 2} y={c.y + 36} textAnchor="middle" fontSize={9.5} fill="#94a3b8">
                {v.asic}
              </text>
            </g>
          );
        })()}
        <text x={1090} y={830} fontSize={9.5} fill="#64748b">
          Click any block for details · drag to pan · wheel to zoom
        </text>

        {/* ===================================================== FLOW */}
        {pts.length > 1 && <polyline points={pts.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke={color} strokeWidth={2.5} strokeDasharray="7 5" opacity={0.55} />}
        <TrafficOverlay mode={mode} />
        <FlowToken pts={pts} color={color} />
      </svg>
      <ZoomControls zoomIn={zoomIn} zoomOut={zoomOut} fit={fit} fullscreenTarget={wrap} />
    </div>
  );
}
