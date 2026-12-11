"use client";
import { useMemo, useState } from "react";
import { COMP, compName } from "@/lib/archsim/catalog";
import { useArch, useSnapshot, useStep } from "@/lib/archsim/store";
import { portOid } from "@/lib/archsim/state";
import type { DbName, Snapshot } from "@/lib/archsim/types";
import { DIFF_STYLE, KIND_STYLE } from "./theme";

type Tab = "component" | "db" | "hw" | "counters";

const DB_TABS: { id: DbName; label: string }[] = [
  { id: "CONFIG_DB", label: "CONFIG_DB" },
  { id: "APPL_DB", label: "APPL_DB" },
  { id: "STATE_DB", label: "STATE_DB" },
  { id: "ASIC_DB", label: "ASIC_DB" },
  { id: "COUNTERS_DB", label: "COUNTERS_DB" },
  { id: "KERNEL", label: "Linux kernel" },
  { id: "DAEMON", label: "FRR / daemons" },
];
const HW_TABS: { id: DbName; label: string }[] = [
  { id: "HW_VLAN", label: "VLAN table" },
  { id: "HW_FDB", label: "FDB table" },
  { id: "HW_ROUTE", label: "Routes (LPM)" },
  { id: "HW_NEIGH", label: "Host / next-hop" },
  { id: "HW_RIF", label: "Router intfs" },
  { id: "HW_ACL", label: "ACL TCAM" },
  { id: "HW_QOS", label: "QoS queues" },
  { id: "HW_PORT", label: "Ports" },
  { id: "HW_LAG", label: "LAGs" },
  { id: "HW_TRAP", label: "CPU traps" },
  { id: "HW_SAMPLER", label: "sFlow samplers" },
  { id: "HW_TUNNEL", label: "Tunnels" },
];

const DB_FOR_COMP: Record<string, DbName> = { config_db: "CONFIG_DB", appl_db: "APPL_DB", state_db: "STATE_DB", asic_db: "ASIC_DB", counters_db: "COUNTERS_DB", netdev: "KERNEL", zebra: "DAEMON", bgpd: "DAEMON" };

export function Inspector() {
  const [tab, setTab] = useState<Tab>("component");
  const [db, setDb] = useState<DbName>("CONFIG_DB");
  const [hw, setHw] = useState<DbName>("HW_VLAN");
  const step = useStep();
  const tabs: [Tab, string][] = [
    ["component", "Component"],
    ["db", "Databases"],
    ["hw", "ASIC tables"],
    ["counters", "Counters"],
  ];
  const changed = (names: DbName[]) => step?.diffs.some((d) => names.includes(d.db));
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex border-b border-edge bg-panel">
        {tabs.map(([t, l]) => (
          <button key={t} onClick={() => setTab(t)} className={`relative flex-1 px-1 py-1.5 text-[11px] font-medium ${tab === t ? "border-b-2 border-accent-2 text-accent-2" : "text-[#8b98a5] hover:text-[#e6edf3]"}`}>
            {l}
            {((t === "db" && changed(DB_TABS.map((d) => d.id))) || (t === "hw" && changed(HW_TABS.map((d) => d.id)))) && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-emerald-400" />}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {tab === "component" && <ComponentInfo openDb={(d) => (setDb(d), setTab("db"))} />}
        {tab === "db" && <DbBrowser tabs={DB_TABS} cur={db} set={setDb} />}
        {tab === "hw" && <DbBrowser tabs={HW_TABS} cur={hw} set={setHw} note="Simulated silicon state — what the forwarding pipeline actually uses. Compare it with ASIC_DB to spot mismatches." />}
        {tab === "counters" && <CountersView />}
      </div>
    </div>
  );
}

function ComponentInfo({ openDb }: { openDb(d: DbName): void }) {
  const id = useArch((s) => s.selected);
  const v = useArch((s) => s.sim.vendor);
  const snap = useSnapshot();
  const c = id ? COMP[id] : undefined;
  if (!c) return <div className="p-3 text-xs text-[#8b98a5]">Click any component on the diagram or in the explorer.</div>;
  const ks = KIND_STYLE[c.kind];
  const port = c.id.startsWith("port:") ? c.id.slice(5) : undefined;
  const vendorNote: Record<string, string[]> = {
    asic: [v.asic, ...v.notes, `Ingress order: ${v.ingressOrder.join(" → ")}`],
    sdk: [v.sdk, `Shell: ${v.shell}`],
    sai: [v.saiLib],
    drivers: [v.kernelDriver, v.cpuPath],
    cpu: [v.cpu],
    pcie: [`ASIC PCI vendor ID ${v.pciVendorId}`],
    onie: [`Installer for this platform: ${v.installer}`],
  };
  const Section = ({ t, items }: { t: string; items: string[] }) =>
    items.length ? (
      <div>
        <div className="panel-title mb-0.5">{t}</div>
        <ul className="list-disc space-y-0.5 pl-4 text-[#c9d1d9]">
          {items.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </div>
    ) : null;
  return (
    <div className="space-y-2.5 p-3 text-xs">
      <div>
        <div className="flex items-center gap-2">
          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: ks.fill, color: ks.text, border: `1px solid ${ks.stroke}` }}>
            {ks.label}
          </span>
          <span className="text-[10px] text-[#5f6b7a]">{c.group}</span>
        </div>
        <div className="mt-1 text-sm font-semibold text-[#e6edf3]">{compName(c.id, v)}</div>
        <p className="text-[#c9d1d9]">{c.summary}</p>
      </div>
      <div>
        <div className="panel-title mb-0.5">Purpose</div>
        <p className="text-[#c9d1d9]">{c.purpose}</p>
      </div>
      {vendorNote[c.id] && <Section t={`In this profile (${v.label})`} items={vendorNote[c.id]} />}
      <Section t="Examples" items={c.examples} />
      <Section t="Functions" items={c.functions} />
      <Section t="Interacts with" items={c.interactions} />
      {DB_FOR_COMP[c.id] && (
        <button onClick={() => openDb(DB_FOR_COMP[c.id])} className="btn w-full text-center text-xs">
          Open {DB_FOR_COMP[c.id]} ({Object.keys(snap.dbs[DB_FOR_COMP[c.id]]).length} keys)
        </button>
      )}
      {port && <PortLive port={port} snap={snap} />}
    </div>
  );
}

function PortLive({ port, snap }: { port: string; snap: Snapshot }) {
  const rows: [string, Record<string, string> | undefined][] = [
    [`CONFIG_DB PORT|${port}`, snap.dbs.CONFIG_DB[`PORT|${port}`]],
    [`APPL_DB PORT_TABLE:${port}`, snap.dbs.APPL_DB[`PORT_TABLE:${port}`]],
    [`HW_PORT ${port}`, snap.dbs.HW_PORT[port]],
    [`STATE_DB TRANSCEIVER_INFO|${port}`, snap.dbs.STATE_DB[`TRANSCEIVER_INFO|${port}`]],
  ];
  const c = snap.counters.ports[port];
  return (
    <div className="space-y-1">
      <div className="panel-title">Live state</div>
      {rows.map(([k, r]) => (
        <div key={k} className="rounded border border-edge bg-panel-2 p-1.5">
          <div className="text-[10px] text-[#8b98a5]">{k}</div>
          <div className="break-all text-[11px] text-[#c9d1d9]">{r ? Object.entries(r).map(([a, b]) => `${a}=${b}`).join("  ") : "(none)"}</div>
        </div>
      ))}
      {c && <div className="text-[11px] text-[#c9d1d9]">RX {c.rxPkts} · TX {c.txPkts} · RX drops {c.rxDrops} · TX drops {c.txDrops}</div>}
      <div className="text-[10px] text-[#5f6b7a]">ASIC port OID {portOid(port)}</div>
    </div>
  );
}

function DbBrowser({ tabs, cur, set, note }: { tabs: { id: DbName; label: string }[]; cur: DbName; set(d: DbName): void; note?: string }) {
  const [q, setQ] = useState("");
  const [onlyChanged, setOnlyChanged] = useState(false);
  const snap = useSnapshot();
  const step = useStep();
  const prev = useArch((s) => s.log[s.index - 1]?.snapshot);
  const diffs = useMemo(() => new Map((step?.diffs ?? []).filter((d) => d.db === cur).map((d) => [d.key, d.op])), [step, cur]);
  const table = snap.dbs[cur];
  const keys = useMemo(() => {
    const all = new Set(Object.keys(table));
    for (const [k, op] of diffs) if (op === "del") all.add(k);
    const t = q.toLowerCase();
    return [...all].filter((k) => (!t || k.toLowerCase().includes(t) || JSON.stringify(table[k] ?? {}).toLowerCase().includes(t)) && (!onlyChanged || diffs.has(k))).sort((a, b) => Number(diffs.has(b)) - Number(diffs.has(a)) || a.localeCompare(b, undefined, { numeric: true }));
  }, [table, diffs, q, onlyChanged]);
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap gap-1 border-b border-edge p-1.5">
        {tabs.map((t) => {
          const n = (step?.diffs ?? []).filter((d) => d.db === t.id).length;
          return (
            <button key={t.id} onClick={() => set(t.id)} className={`rounded border px-1.5 py-0.5 text-[10px] ${cur === t.id ? "border-accent-2 bg-accent-2/15 text-accent-2" : "border-edge text-[#8b98a5] hover:text-[#e6edf3]"}`}>
              {t.label}
              {n > 0 && <span className="ml-1 rounded bg-emerald-500/20 px-1 text-emerald-300">{n}</span>}
            </button>
          );
        })}
      </div>
      {note && <div className="px-2 pt-1.5 text-[10px] text-[#8b98a5]">{note}</div>}
      <div className="flex items-center gap-2 p-1.5">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="filter keys / values" className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-2 py-0.5 text-[11px] text-[#e6edf3] outline-none focus:border-accent-2" />
        <label className="flex items-center gap-1 text-[10px] text-[#8b98a5]">
          <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} />
          this step
        </label>
        <span className="text-[10px] tabular-nums text-[#5f6b7a]">{keys.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
        {keys.length === 0 && <div className="p-2 text-[11px] text-[#5f6b7a]">(empty)</div>}
        {keys.slice(0, 400).map((k) => {
          const op = diffs.get(k);
          const row = table[k] ?? prev?.dbs[cur][k];
          return (
            <div key={k} className={`mb-0.5 rounded px-1.5 py-1 ${op ? DIFF_STYLE[op] : "bg-panel-2/50"}`}>
              <div className="break-all text-[11px] text-[#e6edf3]">
                {op && <span className={`mr-1 text-[9px] font-bold uppercase ${op === "add" ? "text-emerald-300" : op === "mod" ? "text-amber-300" : "text-red-300"}`}>{op === "add" ? "new" : op === "mod" ? "mod" : "del"}</span>}
                {k}
              </div>
              {row && (
                <div className="break-all text-[10.5px] leading-snug text-[#8b98a5]">
                  {Object.entries(row).map(([a, b]) => (
                    <span key={a} className="mr-2 inline-block">
                      <span className="text-[#79c0ff]">{a}</span>=<span className="text-[#c9d1d9]">{b}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CountersView() {
  const snap = useSnapshot();
  const c = snap.counters;
  const ports = Object.entries(c.ports).filter(([p, x]) => x.rxPkts || x.txPkts || x.rxDrops || x.txDrops || snap.dbs.HW_PORT[p]?.oper === "up");
  const th = "px-1.5 py-1 text-left font-medium text-[#8b98a5]";
  const td = "px-1.5 py-0.5 tabular-nums";
  return (
    <div className="space-y-3 p-2 text-[11px]">
      <div>
        <div className="panel-title mb-1">Port counters (ASIC)</div>
        <table className="w-full">
          <thead>
            <tr className="border-b border-edge">
              <th className={th}>Port</th>
              <th className={th}>RX</th>
              <th className={th}>RX drop</th>
              <th className={th}>TX</th>
              <th className={th}>TX drop</th>
            </tr>
          </thead>
          <tbody>
            {ports.map(([p, x]) => (
              <tr key={p} className="border-b border-edge/40">
                <td className={`${td} text-[#c9d1d9]`}>{p}</td>
                <td className={td}>{x.rxPkts.toLocaleString()}</td>
                <td className={`${td} ${x.rxDrops ? "text-red-300" : ""}`}>{x.rxDrops.toLocaleString()}</td>
                <td className={td}>{x.txPkts.toLocaleString()}</td>
                <td className={`${td} ${x.txDrops ? "text-red-300" : ""}`}>{x.txDrops.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <div className="panel-title mb-1">Egress queues</div>
        {Object.keys(c.queues).length === 0 && <div className="text-[#5f6b7a]">(no traffic yet)</div>}
        {Object.entries(c.queues).map(([k, q]) => {
          const total = q.pkts + q.drops || 1;
          return (
            <div key={k} className="mb-1">
              <div className="flex justify-between text-[#c9d1d9]">
                <span>
                  {k.replace("|", " · queue ")} {Number(k.split("|")[1]) >= 5 ? "(strict)" : "(DWRR)"}
                </span>
                <span className="tabular-nums">
                  {q.pkts.toLocaleString()} sent · <span className={q.drops ? "text-red-300" : ""}>{q.drops.toLocaleString()} dropped</span>
                </span>
              </div>
              <div className="flex h-1.5 overflow-hidden rounded bg-panel-3">
                <div className="bg-cyan-400" style={{ width: `${(q.pkts / total) * 100}%` }} />
                <div className="bg-red-500" style={{ width: `${(q.drops / total) * 100}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <div>
        <div className="panel-title mb-1">CPU (CoPP) queues</div>
        {Object.keys(c.cpu).length === 0 && <div className="text-[#5f6b7a]">(nothing reached the CPU)</div>}
        {Object.entries(c.cpu).map(([k, q]) => (
          <div key={k} className="flex justify-between text-[#c9d1d9]">
            <span>{k}</span>
            <span className="tabular-nums text-amber-300">{q.pkts.toLocaleString()}</span>
          </div>
        ))}
      </div>
      <div>
        <div className="panel-title mb-1">ACL hits · sFlow</div>
        {Object.entries(c.acl).map(([k, n]) => (
          <div key={k} className="flex justify-between text-[#c9d1d9]">
            <span>{k}</span>
            <span className="tabular-nums">{n.toLocaleString()}</span>
          </div>
        ))}
        <div className="flex justify-between text-[#c9d1d9]">
          <span>sFlow samples / datagrams</span>
          <span className="tabular-nums">
            {c.sflowSamples} / {c.sflowDatagrams}
          </span>
        </div>
      </div>
    </div>
  );
}
