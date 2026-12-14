"use client";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { PORT_NAMES } from "@/lib/archsim/catalog";
import type { CaptureMode } from "@/lib/archsim/protocol";
import { useArch, useSnapshot } from "@/lib/archsim/store";
import type { ViewMode } from "@/lib/archsim/types";
import { AsicView } from "@/components/archsim/AsicView";
import { BoardView } from "@/components/archsim/BoardView";
import { PacketGenerator } from "@/components/archsim/BottomPanels";
import { ExplodedView } from "@/components/archsim/ExplodedView";
import { CountersView } from "@/components/archsim/Inspector";
import { FLOW_COLOR } from "@/components/archsim/theme";
import { Empty, Page, Section, useRunLines } from "../ui";

/* ------------------------------------------------------------- topology */

export function TopologyPage() {
  const snap = useSnapshot();
  const select = useArch((s) => s.select);
  const d = snap.dbs;
  const nodes = useMemo(() => {
    const byPort = new Map<string, { mac: string; vid: string; ip?: string }[]>();
    const ipOf = (mac: string) => Object.entries(d.KERNEL).find(([k, r]) => k.startsWith("neigh|") && r.lladdr === mac)?.[0].slice(6);
    for (const [k, r] of Object.entries(d.HW_FDB)) {
      const [vid, mac] = k.split("|");
      (byPort.get(r.port) ?? byPort.set(r.port, []).get(r.port)!).push({ mac, vid, ip: ipOf(mac) });
    }
    for (const [k, r] of Object.entries(d.KERNEL))
      if (k.startsWith("neigh|") && r.lladdr && !r.dev.startsWith("Vlan") && !byPort.get(r.dev)?.some((h) => h.mac === r.lladdr)) (byPort.get(r.dev) ?? byPort.set(r.dev, []).get(r.dev)!).push({ mac: r.lladdr, vid: "routed", ip: k.slice(6) });
    for (const [k, r] of Object.entries(d.APPL_DB)) if (k.startsWith("LLDP_ENTRY_TABLE:") && !byPort.has(k.slice(17))) byPort.set(k.slice(17), [{ mac: r.lldp_rem_chassis_id, vid: "LLDP", ip: r.lldp_rem_sys_name }]);
    return [...byPort.entries()];
  }, [d]);
  const W = 900;
  const H = 560;
  const cx = W / 2;
  const cy = H / 2;
  return (
    <Page>
      <Section title="Switch and learned neighbours" actions={<span className="text-[11px] text-muted">from HW_FDB, the kernel neighbour table and LLDP</span>}>
        {!nodes.length ? (
          <Empty>No neighbours learned yet. Send traffic from the Traffic Generator (or run a demo) and hosts appear here as the switch learns them.</Empty>
        ) : (
          <svg viewBox={`0 0 ${W} ${H}`} className="h-[480px] w-full rounded bg-[#070a0f]" role="img" aria-label="Topology">
            {nodes.map(([port, hosts], i) => {
              const a = (i / nodes.length) * 2 * Math.PI - Math.PI / 2;
              const x = cx + Math.cos(a) * 220;
              const y = cy + Math.sin(a) * 190;
              const vtep = port.startsWith("VTEP:");
              const up = vtep || port.startsWith("PortChannel") ? d.HW_LAG[port]?.oper !== "down" : d.HW_PORT[port]?.oper === "up";
              return (
                <g key={port} className="cursor-pointer" onClick={() => !vtep && !port.startsWith("PortChannel") && select(`port:${port}`)}>
                  <line x1={cx} y1={cy} x2={x} y2={y} stroke={up ? "#22c55e" : "#ef4444"} strokeWidth={2} strokeDasharray={vtep ? "6 4" : undefined} />
                  <text x={(cx + x) / 2} y={(cy + y) / 2 - 4} textAnchor="middle" fontSize={11} fill="#93c5fd">
                    {vtep ? "VXLAN tunnel" : port}
                  </text>
                  <rect x={x - 85} y={y - 14} width={170} height={16 + hosts.length * 14} rx={6} fill="#111827" stroke={vtep ? "#a78bfa" : "#475569"} />
                  <text x={x} y={y - 2} textAnchor="middle" fontSize={11} fontWeight={700} fill="#e2e8f0">
                    {vtep ? `remote VTEP ${port.slice(5)}` : `hosts on ${port}`}
                  </text>
                  {hosts.slice(0, 6).map((h, k) => (
                    <text key={h.mac + k} x={x} y={y + 12 + k * 14} textAnchor="middle" fontSize={10} fill="#cbd5e1">
                      {h.ip ? `${h.ip} · ` : ""}
                      {h.mac} ({h.vid === "routed" || h.vid === "LLDP" ? h.vid : `VLAN ${h.vid}`})
                    </text>
                  ))}
                </g>
              );
            })}
            <rect x={cx - 90} y={cy - 32} width={180} height={64} rx={10} fill="#0f2a3a" stroke="#22d3ee" strokeWidth={2} />
            <text x={cx} y={cy - 6} textAnchor="middle" fontSize={14} fontWeight={700} fill="#f8fafc">
              sonic (this switch)
            </text>
            <text x={cx} y={cy + 14} textAnchor="middle" fontSize={11} fill="#94a3b8">
              router MAC 0c:42:a1:5e:00:01
            </text>
          </svg>
        )}
      </Section>
      <Section title="Multi-device topology lab">
        <p className="text-xs text-fg2">
          Building whole networks of PCs, routers and switches lives in the separate <Link href="/topology-lab" className="text-accent-2 underline">multi-device topology lab</Link>. Every switch there has its own hardware view. This lab is for something else: the inside of one SONiC switch, process by process, so its switch is not one of that network.
        </p>
      </Section>
    </Page>
  );
}

/* --------------------------------------------------------------- traffic */

export function TrafficPage() {
  const packet = useArch((s) => s.packet);
  const streams = useArch((s) => Object.values(s.streams));
  const start = useArch((s) => s.startStream);
  const send = useArch((s) => s.send);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(0);
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-[300px] border-b border-edge">
        <PacketGenerator />
      </div>
      <div className="p-3">
        <Section
          title="Continuous streams"
          actions={
            <>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="stream name" className="w-32 rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-[11px] text-fg" aria-label="Stream name" />
              <label className="flex items-center gap-1 text-[11px] text-muted">
                stop after
                <input type="number" min={0} value={limit} onChange={(e) => setLimit(Number(e.target.value))} className="w-24 rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-[11px] text-fg" aria-label="Packet limit" />
                pkts (0 = ∞)
              </label>
              <button className="btn-primary text-[11px]" onClick={() => start(name, packet, limit)} data-testid="start-stream">
                ⇶ Start stream from the form above
              </button>
            </>
          }
        >
          <p className="mb-2 text-[11px] text-muted">
            A stream re-sends the form&apos;s packet at its rate. The server injects one aggregated batch per second (pps × 1 s) so counters stay exact while the diagrams animate the flow instead of every packet. Streams keep running when you navigate away or close the tab, until stopped, reset or the session expires.
          </p>
          {!streams.length ? (
            <Empty>No streams. Fill in the packet form and press “Start stream”.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="border-b border-edge text-left text-faint">
                    {["Stream", "Ingress", "Rate", "Sent", "Forwarded", "Dropped", "To CPU", "Last decision", ""].map((h) => (
                      <th key={h} className="px-2 py-1 font-medium">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {streams.map((s) => (
                    <tr key={s.id} className="border-b border-edge/40" data-testid={`stream-${s.id}`}>
                      <td className="px-2 py-1">
                        <span className={`mr-1 inline-block h-2 w-2 rounded-full ${s.running ? "animate-pulse bg-emerald-400" : "bg-faint"}`} />
                        <span className="text-fg">{s.name}</span> <span className="text-faint">({s.id})</span>
                      </td>
                      <td className="px-2 py-1 text-fg2">{s.spec.inPort}</td>
                      <td className="px-2 py-1 text-fg2">
                        {s.spec.rateGbps} Gb/s · {s.pps.toLocaleString()} pps
                      </td>
                      <td className="px-2 py-1 tabular-nums">{s.sent.toLocaleString()}</td>
                      <td className="px-2 py-1 tabular-nums">{s.forwarded.toLocaleString()}</td>
                      <td className={`px-2 py-1 tabular-nums ${s.dropped ? "text-red-400" : ""}`}>{s.dropped.toLocaleString()}</td>
                      <td className="px-2 py-1 tabular-nums">{s.toCpu.toLocaleString()}</td>
                      <td className="max-w-[260px] truncate px-2 py-1 text-muted" title={s.lastDecision}>
                        {s.lastDecision ?? "-"}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1">
                        {s.running ? (
                          <button className="text-amber-500 hover:underline" onClick={() => send({ type: "stream.stop", id: s.id })}>
                            stop
                          </button>
                        ) : (
                          <button className="text-emerald-500 hover:underline" onClick={() => send({ type: "stream.resume", id: s.id })}>
                            start
                          </button>
                        )}{" "}
                        <button className="text-red-400 hover:underline" onClick={() => send({ type: "stream.remove", id: s.id })}>
                          remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- capture */

const MODES: { id: CaptureMode; label: string; note: string }[] = [
  { id: "cpu", label: "CPU · Linux tcpdump", note: "What `tcpdump` on the switch really shows: only packets trapped/copied to the CPU and packets the CPU sends. Hardware-forwarded traffic never appears here." },
  { id: "ingress", label: "ASIC ingress observer", note: "Simulator instrumentation: every frame as it arrives on a front-panel port, before any lookup. Not available on a real switch CPU." },
  { id: "egress", label: "ASIC egress observer", note: "Simulator instrumentation: every frame as it leaves a port, after VLAN/L3 rewrite. Not available on a real switch CPU." },
  { id: "span", label: "SPAN / mirror analyzer", note: "What an analyzer plugged into a SPAN destination port would see. Uses a real mirror-session configured on the switch." },
];

export function CapturePage() {
  const captures = useArch((s) => Object.values(s.captures));
  const lines = useArch((s) => s.captureLines);
  const startCapture = useArch((s) => s.startCapture);
  const send = useArch((s) => s.send);
  const snap = useSnapshot();
  const run = useRunLines();
  const [mode, setMode] = useState<CaptureMode>("cpu");
  const [iface, setIface] = useState("Ethernet0");
  const [nn, setNn] = useState(true);
  const [e, setE] = useState(false);
  const [v, setV] = useState(0);
  const [count, setCount] = useState(0);
  const [filter, setFilter] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [span, setSpan] = useState({ name: "SPAN1", src: "Ethernet0", dst: "Ethernet60", dir: "both" });
  const outRef = useRef<HTMLDivElement>(null);
  const mirrors = Object.entries(snap.dbs.HW_MIRROR ?? {});
  const vlans = Object.keys(snap.dbs.HW_VLAN ?? {}).filter((k) => !k.includes("|"));
  const ifaces = mode === "cpu" ? ["any", ...PORT_NAMES, ...vlans.map((x) => `Vlan${x}`), "eth0"] : mode === "span" ? ["any", ...mirrors.map(([, m]) => m.dst)] : ["any", ...PORT_NAMES];
  const cmd = `tcpdump -i ${iface}${nn ? " -nn" : ""}${e ? " -e" : ""}${v ? ` -${"v".repeat(v)}` : ""}${count ? ` -c ${count}` : ""}${filter.trim() ? ` ${filter.trim()}` : ""}`;
  const current = sel && captures.find((c) => c.id === sel) ? sel : captures[captures.length - 1]?.id;
  useEffect(() => {
    outRef.current?.scrollTo({ top: outRef.current.scrollHeight });
  }, [lines, current]);
  useEffect(() => {
    if (!ifaces.includes(iface)) setIface(ifaces[0]);
  }, [mode]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="flex h-full min-h-[480px] flex-col lg:flex-row">
      <div className="w-full shrink-0 space-y-3 overflow-auto border-b border-edge p-3 text-xs lg:w-96 lg:border-b-0 lg:border-r">
        <div>
          <div className="panel-title mb-1">Capture point</div>
          {MODES.map((m) => (
            <label key={m.id} className={`mb-1 flex cursor-pointer gap-2 rounded border p-2 ${mode === m.id ? "border-accent-2 bg-accent-2/10" : "border-edge"}`}>
              <input type="radio" checked={mode === m.id} onChange={() => setMode(m.id)} />
              <span>
                <span className="font-semibold text-fg">{m.label}</span>
                <span className="block text-[11px] text-muted">{m.note}</span>
              </span>
            </label>
          ))}
        </div>
        {mode === "span" && (
          <div className="rounded border border-edge p-2">
            <div className="panel-title mb-1">Mirror sessions (switch config)</div>
            {mirrors.map(([k, m]) => (
              <div key={k} className="flex items-center gap-1 text-[11px] text-fg2">
                <span className="flex-1">
                  {k}: {m.src} ({m.direction}) → {m.dst}
                </span>
                <button className="text-red-400 hover:underline" onClick={() => run(["end", "configure terminal", `no mirror-session ${k}`, "end"])}>
                  remove
                </button>
              </div>
            ))}
            <div className="mt-1 grid grid-cols-2 gap-1">
              <input value={span.name} onChange={(x) => setSpan({ ...span, name: x.target.value })} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Mirror name" />
              <select value={span.dir} onChange={(x) => setSpan({ ...span, dir: x.target.value })} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Direction">
                {["both", "rx", "tx"].map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
              <select value={span.src} onChange={(x) => setSpan({ ...span, src: x.target.value })} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Source port">
                {PORT_NAMES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
              <select value={span.dst} onChange={(x) => setSpan({ ...span, dst: x.target.value })} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Destination port">
                {PORT_NAMES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </div>
            <button className="btn mt-1 w-full text-center" onClick={() => run(["end", "configure terminal", `mirror-session ${span.name} destination ${span.dst} source ${span.src} direction ${span.dir}`, "end"])}>
              Configure mirror-session via CLI
            </button>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-0.5 text-[10px] text-muted">
            Interface
            <select value={iface} onChange={(x) => setIface(x.target.value)} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg" aria-label="Capture interface">
              {ifaces.map((i) => (
                <option key={i}>{i}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-0.5 text-[10px] text-muted">
            Stop after (-c, 0 = never)
            <input type="number" min={0} value={count} onChange={(x) => setCount(Number(x.target.value))} className="rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg" />
          </label>
        </div>
        <div className="flex flex-wrap gap-3 text-[11px] text-fg2">
          <label>
            <input type="checkbox" checked={nn} onChange={(x) => setNn(x.target.checked)} /> -nn
          </label>
          <label>
            <input type="checkbox" checked={e} onChange={(x) => setE(x.target.checked)} /> -e (link-level)
          </label>
          <label>
            verbosity{" "}
            <select value={v} onChange={(x) => setV(Number(x.target.value))} className="rounded border border-edge bg-panel-2 text-fg">
              <option value={0}>-</option>
              <option value={1}>-v</option>
              <option value={2}>-vv</option>
            </select>
          </label>
        </div>
        <label className="flex flex-col gap-0.5 text-[10px] text-muted">
          Filter (arp, lldp, icmp, tcp, udp, vlan N, port N, host IP, ether host MAC, not …)
          <input value={filter} onChange={(x) => setFilter(x.target.value)} placeholder="e.g. vlan 100 and icmp" className="rounded border border-edge bg-panel-2 px-1.5 py-1 font-mono text-[11px] text-fg" aria-label="Capture filter" />
        </label>
        <code className="block break-all rounded bg-sunken p-1.5 text-[11px] text-code">{cmd}</code>
        <button className="btn-primary w-full text-center" onClick={() => startCapture(mode, cmd)} data-testid="start-capture">
          ◎ Start capture
        </button>
        <p className="text-[11px] text-muted">Starting a capture only observes — it never sends anything onto the network.</p>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap gap-1 border-b border-edge p-1.5">
          {!captures.length && <span className="px-1 text-[11px] text-muted">No captures yet.</span>}
          {captures.map((c) => (
            <button key={c.id} onClick={() => setSel(c.id)} className={`rounded border px-2 py-0.5 text-[11px] ${current === c.id ? "border-accent-2 text-accent-2" : "border-edge text-muted"}`} data-testid={`capture-tab-${c.id}`}>
              <span className={`mr-1 inline-block h-1.5 w-1.5 rounded-full ${c.running ? "animate-pulse bg-emerald-400" : "bg-faint"}`} />
              {c.mode === "cpu" ? "tcpdump" : c.mode} {c.iface} · {c.count}
            </button>
          ))}
        </div>
        {current && (
          <div className="flex items-center gap-2 border-b border-edge px-2 py-1 text-[11px] text-muted">
            <code className="truncate text-code">{captures.find((c) => c.id === current)?.cmd}</code>
            <span className="ml-auto">{captures.find((c) => c.id === current)?.owner === "terminal" ? "started from the CLI" : ""}</span>
            {captures.find((c) => c.id === current)?.running ? (
              <button className="text-amber-500 hover:underline" onClick={() => send({ type: "capture.stop", id: current })}>
                stop (Ctrl+C)
              </button>
            ) : (
              <button className="text-red-400 hover:underline" onClick={() => send({ type: "capture.remove", id: current })}>
                remove
              </button>
            )}
          </div>
        )}
        <div ref={outRef} className="min-h-0 flex-1 overflow-auto bg-sunken p-2 font-mono text-[11.5px] leading-snug text-fg2" data-testid="capture-output">
          {current ? (lines[current] ?? []).map((l, i) => <div key={i} className="whitespace-pre-wrap break-all">{l}</div>) : <Empty>Start a capture on the left. Captures keep running while you use other pages.</Empty>}
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------- packet flow */

export function PacketFlowPage() {
  const log = useArch((s) => s.log);
  const index = useArch((s) => s.index);
  const seek = useArch((s) => s.seek);
  const play = useArch((s) => s.play);
  const view = useArch((s) => s.view);
  const setView = useArch((s) => s.setView);
  const traces = useMemo(() => {
    const out: { group: string; first: number; n: number; err: boolean; id?: string }[] = [];
    log.forEach((s, i) => {
      const last = out[out.length - 1];
      if (last && last.group === s.group) {
        last.n++;
        last.err ||= s.kind === "error";
      } else out.push({ group: s.group, first: i, n: 1, err: s.kind === "error", id: s.packetId ?? s.traceId });
    });
    return out.slice(-200).reverse();
  }, [log]);
  const views: [ViewMode, string][] = [
    ["combined", "Hardware + software"],
    ["hardware", "Hardware"],
    ["software", "Software"],
    ["asic", "ASIC pipeline"],
    ["exploded", "Exploded"],
  ];
  return (
    <div className="flex h-full min-h-[480px] flex-col lg:flex-row">
      <div className="w-full shrink-0 overflow-auto border-b border-edge lg:w-72 lg:border-b-0 lg:border-r">
        <div className="panel-title border-b border-edge px-2 py-1.5">Traces (newest first)</div>
        {!traces.length && <div className="p-3 text-xs text-muted">Run a command or send a single packet — every operation becomes a step-by-step trace with its packet / trace ID.</div>}
        {traces.map((t) => {
          const on = index >= t.first && index < t.first + t.n;
          return (
            <button key={`${t.first}${t.group}`} onClick={() => (seek(t.first), play())} className={`block w-full border-b border-edge/40 px-2 py-1.5 text-left text-[11px] ${on ? "bg-accent-2/15" : "hover:bg-panel-3"}`}>
              <span className={`mr-1 inline-block h-2 w-2 rounded-full`} style={{ background: t.err ? FLOW_COLOR.error : t.group.startsWith("cli") ? FLOW_COLOR.control : FLOW_COLOR.data }} />
              <span className="text-fg">{t.group}</span>
              <span className="block text-faint">
                {t.n} steps{t.id ? ` · ${t.id}` : ""}
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap gap-1 border-b border-edge p-1.5" role="tablist" aria-label="Diagram">
          {views.map(([v, l]) => (
            <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`rounded border px-2 py-0.5 text-[11px] ${view === v ? "border-accent-2 bg-accent-2/15 text-accent-2" : "border-edge text-muted"}`}>
              {l}
            </button>
          ))}
        </div>
        <div className="min-h-[360px] flex-1">{view === "asic" ? <AsicView /> : view === "exploded" ? <ExplodedView /> : <BoardView mode={view} />}</div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- counters */

export function CountersPage() {
  const run = useRunLines();
  return (
    <Page>
      <div className="flex items-center gap-2 text-xs text-muted">
        Counters are polled from the ASIC into COUNTERS_DB (flex counters) and update live while traffic runs.
        <button className="btn ml-auto text-[11px]" onClick={() => run(["end", "clear counters"])}>
          Clear counters
        </button>
      </div>
      <div className="rounded-lg border border-edge bg-panel">
        <CountersView />
      </div>
    </Page>
  );
}
