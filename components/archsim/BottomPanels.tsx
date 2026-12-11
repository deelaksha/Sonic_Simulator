"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { CABLED, PORT_NAMES } from "@/lib/archsim/catalog";
import { useArch } from "@/lib/archsim/store";
import { ROUTER_MAC } from "@/lib/archsim/state";
import type { FlowKind, PacketSpec, Protocol } from "@/lib/archsim/types";
import { FLOW_COLOR, FLOW_LABEL } from "./theme";

/* ================================================================ terminal */

const QUICK = ["show vlan brief", "show mac address-table", "show ip route", "show interface counters", "show running-configuration", "sonic-db-cli ASIC_DB keys *VLAN*", "tcpdump -i Ethernet0", "?"];

export function CliTerminal() {
  const term = useArch((s) => s.term);
  const prompt = useArch((s) => s.prompt);
  const history = useArch((s) => s.history);
  const runCli = useArch((s) => s.runCli);
  const interrupt = useArch((s) => s.interrupt);
  const [line, setLine] = useState("");
  const [hi, setHi] = useState<number | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [term]);

  const submit = () => {
    runCli(line);
    setLine("");
    setHi(null);
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.ctrlKey && e.key.toLowerCase() === "c" && !window.getSelection()?.toString()) {
      e.preventDefault();
      interrupt();
      setLine("");
    } else if (e.key === "Enter") submit();
    else if (e.key === "ArrowUp" && history.length) {
      e.preventDefault();
      const i = hi === null ? history.length - 1 : Math.max(0, hi - 1);
      setHi(i);
      setLine(history[i]);
    } else if (e.key === "ArrowDown" && hi !== null) {
      e.preventDefault();
      const i = hi + 1;
      if (i >= history.length) {
        setHi(null);
        setLine("");
      } else {
        setHi(i);
        setLine(history[i]);
      }
    }
  };
  const tone = { in: "text-fg", out: "text-fg2", err: "text-red-300", info: "text-amber-300/90" };
  return (
    <div className="flex h-full flex-col bg-sunken" onClick={() => input.current?.focus()}>
      <div className="flex items-center gap-2 border-b border-amber-600/40 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-amber-300">
        ⚠ Simulated terminal — shared by every tab of this session · not a real SONiC DUT
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 py-1 font-mono text-[12px] leading-[1.45]">
        {term.map((l, i) => (
          <div key={i} className={`whitespace-pre-wrap break-all ${tone[l.tone]}`}>
            {l.text}
          </div>
        ))}
        <div className="flex items-center" ref={end}>
          <span className="mr-1.5 shrink-0 text-emerald-500">{prompt || "(capturing — Ctrl+C to stop)"}</span>
          <input ref={input} value={line} onChange={(e) => setLine(e.target.value)} onKeyDown={onKey} spellCheck={false} autoCapitalize="off" autoComplete="off" className="min-w-0 flex-1 bg-transparent text-fg caret-emerald-400 outline-none" aria-label="Simulated SONiC CLI input" />
        </div>
      </div>
      <div className="flex gap-1 overflow-x-auto border-t border-edge px-2 py-1">
        {QUICK.map((q) => (
          <button key={q} onClick={(e) => (e.stopPropagation(), runCli(q))} className="shrink-0 rounded border border-edge px-1.5 py-0.5 text-[10px] text-muted hover:border-accent-2 hover:text-accent-2">
            {q}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ======================================================== packet generator */

const PROTOS: Protocol[] = ["icmp", "tcp", "udp", "arp-request", "arp-reply", "ipv6-ns", "lldp", "bgp", "ospf", "vxlan", "l2"];

const PRESETS: { label: string; p: Partial<PacketSpec> }[] = [
  { label: "L2: A → B (same VLAN)", p: { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: "00:00:00:00:00:0b", srcIp: "192.168.10.10", dstIp: "192.168.10.20", protocol: "icmp", tagged: false } },
  { label: "Broadcast ARP who-has", p: { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: "ff:ff:ff:ff:ff:ff", srcIp: "192.168.10.10", dstIp: "192.168.10.1", protocol: "arp-request" } },
  { label: "Routed: A → 192.168.20.20", p: { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: ROUTER_MAC, srcIp: "192.168.10.10", dstIp: "192.168.20.20", protocol: "icmp" } },
  { label: "Tagged VLAN 20 frame", p: { inPort: "Ethernet4", tagged: true, vlan: 20, srcMac: "00:00:00:00:00:0b", dstMac: "00:00:00:00:00:0a", protocol: "icmp" } },
  { label: "LLDP from neighbour", p: { inPort: "Ethernet0", srcMac: "00:1c:73:aa:bb:01", protocol: "lldp" } },
  { label: "BGP UPDATE (peer 10.0.0.2)", p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", dstMac: ROUTER_MAC, srcIp: "10.0.0.2", dstIp: "10.0.0.1", protocol: "bgp", dscp: 48 } },
  { label: "Telnet (ACL test)", p: { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: ROUTER_MAC, srcIp: "192.168.10.10", dstIp: "192.168.20.20", protocol: "tcp", l4Dst: 23 } },
  { label: "Burst 1024 pkts (sFlow)", p: { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: "00:00:00:00:00:0b", protocol: "udp", count: 1024 } },
  { label: "VXLAN from VTEP 2.2.2.2", p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", dstMac: ROUTER_MAC, srcIp: "2.2.2.2", dstIp: "1.1.1.1", protocol: "vxlan", vni: 10010, innerSrcMac: "00:00:00:00:00:bb", innerDstMac: "00:00:00:00:00:0a" } },
];

function L({ t, children }: { t: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-0.5 text-[10px] text-muted">
      {t}
      {children}
    </label>
  );
}

export function PacketGenerator() {
  const p = useArch((s) => s.packet);
  const set = useArch((s) => s.setPacket);
  const send = useArch((s) => s.sendPacket);
  const last = useArch((s) => s.lastPacket);
  const newWindow = useArch((s) => s.newTrafficWindow);
  const f = "w-full rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg outline-none focus:border-accent-2";
  const ip = p.protocol !== "lldp" && p.protocol !== "l2";
  return (
    <div className="flex h-full flex-col overflow-hidden lg:flex-row">
      <div className="min-h-0 flex-1 overflow-auto p-2">
        <div className="mb-2 flex flex-wrap gap-1">
          {PRESETS.map((x) => (
            <button key={x.label} onClick={() => set({ ...x.p, count: x.p.count ?? 1 })} className="rounded border border-edge px-1.5 py-0.5 text-[10px] text-muted hover:border-accent-2 hover:text-accent-2">
              {x.label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-6">
          <L t="Ingress port">
            <select className={f} value={p.inPort} onChange={(e) => set({ inPort: e.target.value })}>
              {PORT_NAMES.map((n) => (
                <option key={n} value={n}>
                  {n}
                  {CABLED.has(n) ? "" : " (empty)"}
                </option>
              ))}
            </select>
          </L>
          <L t="Protocol">
            <select className={f} value={p.protocol} onChange={(e) => set({ protocol: e.target.value as Protocol })}>
              {PROTOS.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </L>
          <L t="Src MAC">
            <input className={f} value={p.srcMac} onChange={(e) => set({ srcMac: e.target.value })} />
          </L>
          <L t="Dst MAC">
            <input className={f} value={p.dstMac} onChange={(e) => set({ dstMac: e.target.value })} disabled={p.protocol === "lldp"} />
          </L>
          <L t="VLAN ID">
            <input className={f} type="number" min={1} max={4094} value={p.vlan} onChange={(e) => set({ vlan: Number(e.target.value) })} />
          </L>
          <label className="flex items-end gap-1.5 pb-1 text-[11px] text-fg2">
            <input type="checkbox" checked={p.tagged} onChange={(e) => set({ tagged: e.target.checked })} /> 802.1Q tagged
          </label>
          {ip && (
            <>
              <L t="Src IP">
                <input className={f} value={p.srcIp} onChange={(e) => set({ srcIp: e.target.value })} />
              </L>
              <L t="Dst IP">
                <input className={f} value={p.dstIp} onChange={(e) => set({ dstIp: e.target.value })} />
              </L>
              <L t="DSCP">
                <input className={f} type="number" min={0} max={63} value={p.dscp} onChange={(e) => set({ dscp: Number(e.target.value) })} />
              </L>
              <L t="TTL">
                <input className={f} type="number" min={0} max={255} value={p.ttl} onChange={(e) => set({ ttl: Number(e.target.value) })} />
              </L>
            </>
          )}
          {(p.protocol === "tcp" || p.protocol === "udp") && (
            <L t="L4 dst port">
              <input className={f} type="number" min={0} max={65535} value={p.l4Dst} onChange={(e) => set({ l4Dst: Number(e.target.value) })} />
            </L>
          )}
          {p.protocol === "bgp" && (
            <L t="Advertised prefix">
              <input className={f} value={p.bgpPrefix} onChange={(e) => set({ bgpPrefix: e.target.value })} />
            </L>
          )}
          {p.protocol === "vxlan" && (
            <>
              <L t="VNI">
                <input className={f} type="number" value={p.vni} onChange={(e) => set({ vni: Number(e.target.value) })} />
              </L>
              <L t="Inner src MAC">
                <input className={f} value={p.innerSrcMac} onChange={(e) => set({ innerSrcMac: e.target.value })} />
              </L>
              <L t="Inner dst MAC">
                <input className={f} value={p.innerDstMac} onChange={(e) => set({ innerDstMac: e.target.value })} />
              </L>
            </>
          )}
          <L t="Size (bytes)">
            <input className={f} type="number" min={1} max={16000} value={p.size} onChange={(e) => set({ size: Number(e.target.value) })} />
          </L>
          <L t="Packet count">
            <input className={f} type="number" min={1} max={100000000} value={p.count} onChange={(e) => set({ count: Number(e.target.value) })} />
          </L>
          <L t="Rate (Gb/s)">
            <input className={f} type="number" min={0.001} step={0.5} value={p.rateGbps} onChange={(e) => set({ rateGbps: Number(e.target.value) })} />
          </L>
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <button onClick={() => send()} className="btn-primary px-4 text-xs">
            ▶ Send packet(s)
          </button>
          <button onClick={newWindow} className="btn text-xs" title="QoS congestion is computed per traffic window; start a fresh one">
            New traffic window
          </button>
          <span className="self-center text-[10px] text-faint">Router MAC {ROUTER_MAC} · one representative packet is animated, counters scale by count.</span>
        </div>
      </div>
      <div className="shrink-0 border-t border-edge p-2 text-xs lg:w-72 lg:border-l lg:border-t-0">
        <div className="panel-title mb-1">Last result</div>
        {!last && <div className="text-faint">Send a packet to see the forwarding decision.</div>}
        {last && (
          <div className="space-y-1">
            <div className="text-[11px] text-muted">{last.summary}</div>
            <div className={`text-sm font-semibold ${last.decision === "dropped" ? "text-red-300" : last.decision === "trapped" ? "text-amber-300" : "text-cyan-300"}`}>{last.decision.toUpperCase()}</div>
            {last.egress.length > 0 && <div>Egress: {last.egress.join(", ")}</div>}
            {last.dropReason && <div className="text-red-300">Reason: {last.dropReason}</div>}
            {last.drops > 0 && !last.dropReason && <div className="text-red-300">{last.drops.toLocaleString()} tail-dropped (congestion)</div>}
            {last.cpu && <div className="text-amber-300">CPU: {last.cpu}</div>}
            {last.sampled > 0 && <div className="text-emerald-300">sFlow: {last.sampled} sample(s)</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/* ================================================================ timeline */

export function Timeline() {
  const log = useArch((s) => s.log);
  const index = useArch((s) => s.index);
  const seek = useArch((s) => s.seek);
  const filter = useArch((s) => s.kindFilter);
  const toggle = useArch((s) => s.toggleKind);
  const cur = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cur.current?.scrollIntoView({ block: "nearest" });
  }, [index]);
  const lo = Math.max(0, index - 250);
  const hi = Math.min(log.length, index + 250);
  const rows = useMemo(() => log.slice(lo, hi).map((s, i) => ({ s, i: i + lo })), [log, lo, hi]);
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap gap-1 border-b border-edge p-1.5">
        {(Object.keys(FLOW_COLOR) as FlowKind[]).map((k) => (
          <button key={k} onClick={() => toggle(k)} className={`flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${filter[k] ? "border-edge text-fg2" : "border-transparent text-faint line-through"}`}>
            <span className="h-2 w-2 rounded-full" style={{ background: FLOW_COLOR[k] }} />
            {FLOW_LABEL[k]}
          </button>
        ))}
        <span className="ml-auto self-center text-[10px] text-faint">{log.length} steps</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-1">
        {log.length === 0 && <div className="p-2 text-[11px] text-faint">The event timeline fills as you run scenarios, commands and packets.</div>}
        {rows.map(({ s, i }) => {
          if (!filter[s.kind]) return null;
          const head = i === 0 || log[i - 1].group !== s.group;
          return (
            <div key={s.id}>
              {head && <div className="mt-1 truncate px-1 text-[10px] font-semibold text-muted">{s.group}</div>}
              <button ref={i === index ? cur : undefined} onClick={() => seek(i)} className={`flex w-full items-start gap-1.5 rounded px-1 py-0.5 text-left text-[11px] ${i === index ? "bg-accent-2/15 text-fg" : i < index ? "text-muted hover:bg-panel-3" : "text-faint hover:bg-panel-3"}`}>
                <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: FLOW_COLOR[s.kind] }} />
                <span className="w-8 shrink-0 tabular-nums text-faint">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate">{s.title}</span>
                {s.fault && <span className="text-red-400">⚠</span>}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
