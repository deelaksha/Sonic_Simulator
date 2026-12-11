"use client";
/**
 * Inside the ASIC: the ingress pipeline in the vendor profile's order, lookup
 * tables (with live sizes from the hardware model), the shared buffer / traffic
 * manager, egress queues → scheduler → rewrite → MAC → SerDes, and the CPU port.
 */
import { useMemo, useRef, useState } from "react";
import { useArch, useSnapshot, useStep } from "@/lib/archsim/store";
import { FlowToken } from "./BoardView";
import { FLOW_COLOR } from "./theme";
import { ZoomControls, useZoomPan } from "./zoom";

const INFO: Record<string, string> = {
  a_in_serdes: "Recovers the serial signal (CDR, equalisation) from the cage's 4 lanes.",
  a_in_mac: "PCS decode + RS-FEC, MAC framing, FCS check, runt/giant detection.",
  a_parser: "Extracts L2/L3/L4 header fields into the lookup key.",
  a_tunnel: "Terminates tunnels addressed to a local VTEP (VXLAN decap), maps VNI → VLAN.",
  a_vlan: "Assigns the VLAN (tag or PVID) and applies the ingress VLAN membership filter.",
  a_l2: "Learns the source MAC; looks up the destination MAC in the FDB (hit / miss → flood).",
  a_l3: "Router MAC hit → LPM route lookup → next hop → host (neighbour) table → MAC rewrite.",
  a_acl: "TCAM: CoPP traps (to CPU) and user ACLs — permit / deny / trap / copy.",
  a_qos: "DSCP/PCP → traffic class → egress queue.",
  a_sflow: "Ingress sampler: every N-th packet is copied to the CPU (psample).",
  a_mmu: "Shared packet buffer: the packet waits here; per-port/queue admission.",
  a_tm: "Traffic manager: thresholds, tail drop / WRED, PFC.",
  a_queues: "8 unicast queues per port (plus multicast queues).",
  a_sched: "Strict priority + DWRR decide which queue transmits next.",
  a_rewrite: "Egress edits: VLAN tag add/strip, L3 MAC/TTL rewrite, VXLAN encap.",
  a_eg_mac: "MAC adds FCS; PCS encodes + FEC.",
  a_eg_serdes: "Serialises onto the egress lanes toward the cage.",
  a_cpu: "CPU port: CoPP-policed queues, DMA over PCIe to the kernel driver.",
};

const W = 122;
const H = 66;

export function AsicView() {
  const wrap = useRef<HTMLDivElement>(null);
  const init = { x: 0, y: 0, w: 1300, h: 760 };
  const { vb, svgRef, handlers, zoomIn, zoomOut, fit } = useZoomPan(init);
  const v = useArch((s) => s.vendor);
  const step = useStep();
  const log = useArch((s) => s.log);
  const index = useArch((s) => s.index);
  const snap = useSnapshot();
  const [hover, setHover] = useState<string | null>(null);

  const pos = useMemo(() => {
    const p: Record<string, { x: number; y: number; w: number; h: number }> = {};
    const row1 = ["a_in_serdes", "a_in_mac", ...v.ingressOrder.map((s) => `a_${s}`)];
    row1.forEach((id, i) => (p[id] = { x: 30 + i * 138, y: 150, w: W, h: H }));
    p.a_sflow = { x: 30, y: 315, w: 180, h: H };
    p.a_mmu = { x: 440, y: 305, w: 300, h: 86 };
    p.a_tm = { x: 770, y: 315, w: 170, h: H };
    p.a_cpu = { x: 1040, y: 305, w: 230, h: 86 };
    ["a_queues", "a_sched", "a_rewrite", "a_eg_mac", "a_eg_serdes"].forEach((id, i) => (p[id] = { x: 250 + i * 190, y: 470, w: 160, h: H }));
    return p;
  }, [v]);

  const tables = [
    { id: "t_tunnel", over: "a_tunnel", label: "Tunnel / VNI table", n: Object.keys(snap.dbs.HW_TUNNEL).length },
    { id: "t_vlan", over: "a_vlan", label: "VLAN table", n: Object.keys(snap.dbs.HW_VLAN).filter((k) => !k.includes("|")).length },
    { id: "t_fdb", over: "a_l2", label: "FDB (L2 MAC)", n: Object.keys(snap.dbs.HW_FDB).length },
    { id: "t_lpm", over: "a_l3", label: "LPM + host table", n: Object.keys(snap.dbs.HW_ROUTE).length + Object.keys(snap.dbs.HW_NEIGH).filter((k) => !k.startsWith("nh|")).length },
    { id: "t_tcam", over: "a_acl", label: "TCAM (ACL + CoPP)", n: Object.values(snap.dbs.HW_ACL).filter((r) => r.kind === "entry").length + Object.keys(snap.dbs.HW_TRAP).length },
  ];
  const tableFor: Record<string, string> = { a_tunnel: "t_tunnel", a_vlan: "t_vlan", a_l2: "t_fdb", a_l3: "t_lpm", a_acl: "t_tcam" };

  const color = step ? FLOW_COLOR[step.kind] : "#22d3ee";
  const current = step?.asic ?? [];
  const traffic = useArch((s) => s.traffic);
  const streams = useArch((s) => s.streams);
  const streamStages = new Set(Object.entries(traffic).filter(([id, t]) => streams[id]?.running && Date.now() - t.ts < 3500).flatMap(([, t]) => t.batch.asic));
  const visited = useMemo(() => {
    const s = new Set<string>();
    if (!step) return s;
    for (let i = index; i >= 0 && log[i]?.group === step.group; i--) for (const a of log[i].asic ?? []) s.add(a);
    return s;
  }, [log, index, step]);

  const ctr = (id: string) => ({ x: pos[id].x + pos[id].w / 2, y: pos[id].y + pos[id].h / 2 });
  const pts = current.filter((a) => pos[a]).map(ctr);

  const row1 = ["a_in_serdes", "a_in_mac", ...v.ingressOrder.map((s) => `a_${s}`)];
  const edges: [string, string][] = [
    ...row1.slice(1).map((id, i) => [row1[i], id] as [string, string]),
    [row1[row1.length - 1], "a_mmu"],
    ["a_mmu", "a_tm"],
    ["a_tm", "a_queues"],
    ["a_queues", "a_sched"],
    ["a_sched", "a_rewrite"],
    ["a_rewrite", "a_eg_mac"],
    ["a_eg_mac", "a_eg_serdes"],
    ["a_parser", "a_sflow"],
    ["a_acl", "a_cpu"],
  ];

  const show = hover ?? current[current.length - 1];

  return (
    <div ref={wrap} className="relative h-full w-full overflow-hidden bg-[#06090e]">
      <svg ref={svgRef} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} className="h-full w-full cursor-grab touch-none select-none" preserveAspectRatio="xMidYMid meet" {...handlers} role="img" aria-label="ASIC internal pipeline">
        <defs>
          <filter id="aglow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="4" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="#475569" />
          </marker>
        </defs>
        <rect x={10} y={10} width={1280} height={600} rx={18} fill="#0d1117" stroke="#b08d57" strokeWidth={2} />
        <text x={30} y={36} fontSize={15} fontWeight={700} fill="#f8fafc">
          Inside the {v.asicShort} — simulated, simplified forwarding pipeline
        </text>
        <text x={30} y={56} fontSize={11} fill="#94a3b8">
          Stage order and names come from the {v.label} profile. Illustrative only — real silicon has many more stages and is not emulated here.
        </text>
        <text x={30} y={138} fontSize={11} fill="#22d3ee" letterSpacing={2}>
          INGRESS PIPELINE ▶
        </text>
        <text x={250} y={460} fontSize={11} fill="#22d3ee" letterSpacing={2}>
          EGRESS PIPELINE ▶
        </text>

        {edges.map(([a, b]) => {
          const A = ctr(a);
          const B = ctr(b);
          const on = visited.has(a) && visited.has(b);
          const d = A.y === B.y ? `M${pos[a].x + pos[a].w},${A.y} L${pos[b].x},${B.y}` : `M${A.x},${A.y} L${A.x},${(A.y + B.y) / 2} L${B.x},${(A.y + B.y) / 2} L${B.x},${B.y}`;
          return <path key={`${a}${b}`} d={d} fill="none" stroke={on ? color : "#334155"} strokeWidth={on ? 2.5 : 1.5} markerEnd="url(#arr)" opacity={on ? 0.9 : 1} />;
        })}

        {tables.map((t) => {
          const s = pos[t.over];
          if (!s) return null;
          const lit = current.some((a) => tableFor[a] === t.id);
          return (
            <g key={t.id}>
              <rect x={s.x} y={74} width={s.w} height={44} rx={6} fill={lit ? "#1e1b4b" : "#111827"} stroke={lit ? color : "#374151"} strokeDasharray="4 3" />
              <text x={s.x + s.w / 2} y={92} textAnchor="middle" fontSize={10} fill="#c7d2fe">
                {t.label}
              </text>
              <text x={s.x + s.w / 2} y={108} textAnchor="middle" fontSize={10} fill="#94a3b8">
                {t.n} entr{t.n === 1 ? "y" : "ies"}
              </text>
              <line x1={s.x + s.w / 2} y1={118} x2={s.x + s.w / 2} y2={150} stroke={lit ? color : "#374151"} strokeDasharray="3 3" />
            </g>
          );
        })}

        {Object.entries(pos).map(([id, p]) => {
          const on = current.includes(id);
          const seen = visited.has(id) || streamStages.has(id);
          return (
            <g key={id} onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)} onClick={() => setHover(id)} className="cursor-pointer">
              <title>{INFO[id]}</title>
              <rect x={p.x} y={p.y} width={p.w} height={p.h} rx={8} fill={on ? "#0f2a3a" : seen ? "#0d1f2b" : id === "a_cpu" ? "#2a1d06" : "#151b25"} stroke={on ? color : seen ? color : id === "a_cpu" ? "#f59e0b" : "#3b4757"} strokeOpacity={seen && !on ? 0.5 : 1} strokeWidth={on ? 3 : 1.4} filter={on ? "url(#aglow)" : undefined} />
              <foreignObject x={p.x + 4} y={p.y + 4} width={p.w - 8} height={p.h - 8}>
                <div className="flex h-full items-center justify-center text-center text-[11px] leading-tight text-[#e2e8f0]">{v.stageLabels[id] ?? id}</div>
              </foreignObject>
            </g>
          );
        })}
        <path d={`M${pos.a_cpu.x + pos.a_cpu.w / 2},${pos.a_cpu.y + pos.a_cpu.h} L${pos.a_cpu.x + pos.a_cpu.w / 2},${pos.a_cpu.y + pos.a_cpu.h + 40}`} fill="none" stroke="#f59e0b" strokeWidth={2} strokeDasharray="6 4" markerEnd="url(#arr)" />
        <text x={pos.a_cpu.x + pos.a_cpu.w / 2 - 8} y={pos.a_cpu.y + pos.a_cpu.h + 30} fontSize={10} fill="#fbbf24" textAnchor="end">
          PCIe DMA → driver → CPU
        </text>
        <text x={1110} y={530} fontSize={10} fill="#94a3b8">
          → egress port / wire
        </text>

        <FlowToken pts={pts} color={color} filter="url(#aglow)" />

        {show && INFO[show] && (
          <foreignObject x={30} y={552} width={1240} height={50}>
            <div className="text-[12px] leading-snug text-fg2">
              <span className="font-semibold text-accent-2">{v.stageLabels[show]}: </span>
              {INFO[show]}
            </div>
          </foreignObject>
        )}

        {/* explanation */}
        <g>
          <rect x={10} y={624} width={640} height={128} rx={10} fill="#0b1220" stroke="#1e3a5f" />
          <text x={24} y={646} fontSize={12} fontWeight={700} fill="#22d3ee">
            Why forwarded packets never touch the CPU
          </text>
          <foreignObject x={24} y={652} width={612} height={96}>
            <div className="text-[11px] leading-snug text-[#cbd5e1]">
              The ASIC holds its own copies of the VLAN, FDB, route, host and ACL tables (programmed earlier by syncd → SAI → SDK). Every lookup above happens in silicon at line rate — billions of packets per second — while the CPU has a PCIe link of a few Gb/s. Only packets the tables explicitly send to the CPU port (trap / copy / sample / neighbour miss) cross PCIe.
            </div>
          </foreignObject>
          <rect x={660} y={624} width={630} height={128} rx={10} fill="#1a1405" stroke="#78350f" />
          <text x={674} y={646} fontSize={12} fontWeight={700} fill="#f59e0b">
            Why tcpdump on the switch can&apos;t see that traffic
          </text>
          <foreignObject x={674} y={652} width={604} height={96}>
            <div className="text-[11px] leading-snug text-[#fde68a]">
              `tcpdump -i Ethernet8` listens on a Linux netdev. A netdev only receives what the driver hands it — packets the ASIC punted to the CPU port. Hardware-switched frames go SerDes → pipeline → SerDes and never exist in kernel memory. To see them, use port mirroring (SPAN/ERSPAN), sFlow sampling or ACL counters.
            </div>
          </foreignObject>
        </g>
      </svg>
      <ZoomControls zoomIn={zoomIn} zoomOut={zoomOut} fit={fit} fullscreenTarget={wrap} />
    </div>
  );
}
