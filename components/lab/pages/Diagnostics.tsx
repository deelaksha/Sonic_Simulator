"use client";
import { useMemo, useState } from "react";
import { compName } from "@/lib/archsim/catalog";
import { FAULT_BY_ID } from "@/lib/archsim/faults";
import type { SessionEvent } from "@/lib/archsim/protocol";
import { useArch } from "@/lib/archsim/store";
import type { DbName, Dbs } from "@/lib/archsim/types";
import { DbBrowser, HW_TABS } from "@/components/archsim/Inspector";
import { FaultPanel } from "@/components/archsim/SidePanels";
import { FLOW_COLOR } from "@/components/archsim/theme";
import { Empty, Page, Section } from "../ui";

/* ------------------------------------------------------------- timeline */

function summary(e: SessionEvent): string {
  switch (e.type) {
    case "step":
      return e.step.title;
    case "traffic":
      return `${e.batch.streamId}: ${e.batch.count.toLocaleString()} pkts → ${e.batch.decision}${e.batch.egress.length ? ` (${e.batch.egress.join(", ")})` : ""}`;
    case "terminal":
      return e.lines.map((l) => l.text).join(" ⏎ ").slice(0, 160);
    case "capture":
      return `${e.captureId}: ${e.lines.length} line(s), ${e.count} total`;
    case "capture.state":
      return `capture ${e.capture.id} ${e.removed ? "removed" : e.capture.running ? "started" : "stopped"}: ${e.capture.cmd}`;
    case "stream.state":
      return `stream ${e.stream.id} ${e.removed ? "removed" : e.stream.running ? "running" : "stopped"} · sent ${e.stream.sent.toLocaleString()}`;
    case "packet.result":
      return `${e.result.summary} → ${e.result.decision}${e.result.dropReason ? ` (${e.result.dropReason})` : ""}`;
    case "faults":
      return `active faults: ${e.faults.join(", ") || "none"}`;
    case "meta":
      return `session "${e.meta.name}" updated`;
    case "reset":
      return `switch reset: ${e.reason}`;
  }
}

const TYPES = ["step", "traffic", "terminal", "capture", "capture.state", "stream.state", "packet.result", "faults", "reset", "meta"];

export function EventLog({ compact = false }: { compact?: boolean }) {
  const events = useArch((s) => s.events);
  const log = useArch((s) => s.log);
  const seek = useArch((s) => s.seek);
  const [q, setQ] = useState("");
  const [type, setType] = useState("");
  const [onlyErr, setOnlyErr] = useState(false);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return events
      .filter((e) => (!type || e.type === type) && (!onlyErr || e.status === "error" || e.status === "drop") && (!t || `${e.traceId ?? ""} ${e.packetId ?? ""} ${e.source} ${e.destination} ${summary(e)}`.toLowerCase().includes(t)))
      .slice(-600)
      .reverse();
  }, [events, q, type, onlyErr]);
  const stepIdx = (seq: number) => log.findIndex((s) => s.seq === seq);
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge p-1.5 text-[11px]">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="filter: trace / packet id, component, text" className="min-w-[160px] flex-1 rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-fg" aria-label="Filter events" />
        <select value={type} onChange={(e) => setType(e.target.value)} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Event type">
          <option value="">all types</option>
          {TYPES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <label className="text-muted">
          <input type="checkbox" checked={onlyErr} onChange={(e) => setOnlyErr(e.target.checked)} /> errors/drops
        </label>
        <span className="ml-auto text-faint">{events.length} events</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!rows.length ? (
          <div className="p-3">
            <Empty>No events{events.length ? " match the filter" : " yet"}.</Empty>
          </div>
        ) : (
          <table className="w-full text-[11px]">
            {!compact && (
              <thead className="sticky top-0 bg-panel">
                <tr className="border-b border-edge text-left text-faint">
                  {["#", "time", "type", "source → destination", "status", "trace / packet", "event"].map((h) => (
                    <th key={h} className="px-1.5 py-1 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {rows.map((e) => {
                const idx = e.type === "step" ? stepIdx(e.seq) : -1;
                const color = e.type === "step" ? FLOW_COLOR[e.step.kind] : e.type === "traffic" ? FLOW_COLOR[e.kind] : "#64748b";
                return (
                  <tr key={e.seq} onClick={idx >= 0 ? () => seek(idx) : undefined} className={`border-b border-edge/30 ${idx >= 0 ? "cursor-pointer hover:bg-panel-3" : ""}`}>
                    <td className="px-1.5 py-0.5 tabular-nums text-faint">{e.seq}</td>
                    <td className="whitespace-nowrap px-1.5 py-0.5 tabular-nums text-faint">{new Date(e.ts).toLocaleTimeString()}</td>
                    <td className="whitespace-nowrap px-1.5 py-0.5">
                      <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: color }} />
                      <span className="text-muted">{e.type}</span>
                    </td>
                    {!compact && (
                      <td className="whitespace-nowrap px-1.5 py-0.5 text-muted">
                        {e.source} → {e.destination}
                      </td>
                    )}
                    <td className={`px-1.5 py-0.5 ${e.status === "error" || e.status === "drop" ? "text-red-400" : "text-faint"}`}>{e.status}</td>
                    {!compact && <td className="whitespace-nowrap px-1.5 py-0.5 font-mono text-code">{e.packetId ?? e.traceId ?? ""}</td>}
                    <td className="max-w-[640px] truncate px-1.5 py-0.5 text-fg2" title={summary(e)}>
                      {summary(e)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- syslog */

const PROC: Record<string, string> = {
  klish: "mgmt-framework#klish",
  restconf: "mgmt-framework#rest_server",
  translib: "mgmt-framework#rest_server",
  xfmr: "mgmt-framework#rest_server",
  cvl: "mgmt-framework#rest_server",
  config_db: "database#redis",
  appl_db: "database#redis",
  orchagent: "swss#orchagent",
  asic_db: "swss#orchagent",
  vlanmgrd: "swss#vlanmgrd",
  intfmgrd: "swss#intfmgrd",
  portmgrd: "swss#portmgrd",
  sflowmgrd: "swss#sflowmgrd",
  vxlanmgrd: "swss#vxlanmgrd",
  neighsyncd: "swss#neighsyncd",
  syncd: "syncd#syncd",
  sai: "syncd#syncd",
  sdk: "syncd#SDK",
  bgpcfgd: "bgp#bgpcfgd",
  bgpd: "bgp#bgpd",
  ospfd: "bgp#ospfd",
  zebra: "bgp#zebra",
  fpmsyncd: "bgp#fpmsyncd",
  lldpd: "lldp#lldpd",
  hsflowd: "sflow#hsflowd",
  teamd: "teamd#teamsyncd",
  iccpd: "iccpd#iccpd",
  netdev: "kernel",
  asic: "syncd#SDK",
};

interface LogLine {
  seq: number;
  ts: number;
  level: "ERR" | "WARNING" | "NOTICE" | "INFO";
  proc: string;
  msg: string;
}

function toLogs(e: SessionEvent): LogLine[] {
  const L = (level: LogLine["level"], proc: string, msg: string): LogLine => ({ seq: e.seq, ts: e.ts, level, proc, msg });
  switch (e.type) {
    case "step": {
      const s = e.step;
      if (s.kind === "data") return [];
      const proc = PROC[s.nodes.find((n) => PROC[n]) ?? ""] ?? "sonic";
      return [L(s.kind === "error" ? "ERR" : s.kind === "cpu" ? "NOTICE" : "INFO", proc, `${s.title}${s.packetId ? ` [${s.packetId}]` : ""}`)];
    }
    case "terminal":
      return e.lines.filter((l) => l.tone === "in" && !l.text.startsWith("#")).map((l) => L("INFO", "mgmt-framework#klish", `admin: ${l.text}`));
    case "capture.state":
      return e.capture.mode === "cpu" && !e.removed ? [L("INFO", "kernel", `device ${e.capture.iface} ${e.capture.running ? "entered" : "left"} promiscuous mode`)] : [];
    case "traffic":
      return e.batch.decision === "dropped" || e.batch.drops ? [L("WARNING", "syncd#SDK", `${e.batch.streamId}: ${(e.batch.decision === "dropped" ? e.batch.count : e.batch.drops).toLocaleString()} packets dropped in hardware`)] : [];
    case "faults":
      return [L("WARNING", "debug", `fault injection now: ${e.faults.join(", ") || "none"}`)];
    case "reset":
      return [L("NOTICE", "systemd", `switch state reset (${e.reason})`)];
    case "packet.result":
      return e.result.decision === "dropped" ? [L("WARNING", "syncd#SDK", `${e.packetId}: dropped — ${e.result.dropReason}`)] : [];
    default:
      return [];
  }
}

export function SysLog({ compact = false }: { compact?: boolean }) {
  const events = useArch((s) => s.events);
  const [min, setMin] = useState<"INFO" | "NOTICE" | "WARNING" | "ERR">("INFO");
  const [q, setQ] = useState("");
  const rank = { INFO: 0, NOTICE: 1, WARNING: 2, ERR: 3 };
  const lines = useMemo(() => {
    const t = q.trim().toLowerCase();
    return events
      .flatMap(toLogs)
      .filter((l) => rank[l.level] >= rank[min] && (!t || `${l.proc} ${l.msg}`.toLowerCase().includes(t)))
      .slice(-800);
  }, [events, min, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const color = { INFO: "text-fg2", NOTICE: "text-cyan-500", WARNING: "text-amber-500", ERR: "text-red-400" };
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 border-b border-edge p-1.5 text-[11px]">
        <span className="text-faint">/var/log/syslog</span>
        <select value={min} onChange={(e) => setMin(e.target.value as typeof min)} className="rounded border border-edge bg-panel-2 px-1 py-0.5 text-fg" aria-label="Minimum severity">
          {(["INFO", "NOTICE", "WARNING", "ERR"] as const).map((l) => (
            <option key={l}>{l}</option>
          ))}
        </select>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="grep…" className="flex-1 rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-fg" aria-label="Search logs" />
      </div>
      <div className={`min-h-0 flex-1 overflow-auto bg-sunken p-2 font-mono ${compact ? "text-[11px]" : "text-[11.5px]"} leading-snug`}>
        {!lines.length && <div className="text-muted">No log lines yet.</div>}
        {lines.map((l, i) => (
          <div key={`${l.seq}-${i}`} className={color[l.level]}>
            {new Date(l.ts).toLocaleTimeString()} sonic {l.level} {l.proc}: {l.msg}
          </div>
        ))}
      </div>
    </div>
  );
}

export function TimelinePage() {
  return (
    <div className="h-full min-h-[400px]">
      <EventLog />
    </div>
  );
}

export function LogsPage() {
  return (
    <div className="h-full min-h-[400px]">
      <SysLog />
    </div>
  );
}

export function HardwareTablesPage() {
  const [db, setDb] = useState<DbName>("HW_VLAN");
  return (
    <div className="h-full min-h-[400px]">
      <DbBrowser tabs={HW_TABS} cur={db} set={setDb} note="Simulated silicon state — what the forwarding pipeline actually uses (the equivalent of bcmcmd / CPSS shell dumps). Compare it with ASIC_DB to spot mismatches." />
    </div>
  );
}

/* -------------------------------------------------------------- failures */

export function FailuresPage() {
  const events = useArch((s) => s.events);
  const fired = events.filter((e) => e.type === "step" && e.step.fault).slice(-30).reverse();
  return (
    <div className="flex h-full min-h-[400px] flex-col lg:flex-row">
      <div className="w-full shrink-0 border-b border-edge lg:w-96 lg:border-b-0 lg:border-r">
        <FaultPanel />
      </div>
      <div className="min-w-0 flex-1 overflow-auto p-3">
        <Section title="Where injected faults fired">
          {!fired.length ? (
            <Empty>No fault has fired yet. Enable one on the left and run a command or packet — or press Reproduce.</Empty>
          ) : (
            <ul className="space-y-2 text-xs">
              {fired.map((e) => {
                if (e.type !== "step" || !e.step.fault) return null;
                const f = FAULT_BY_ID[e.step.fault];
                return (
                  <li key={e.seq} className="rounded border border-red-500/40 bg-red-500/5 p-2">
                    <div className="font-semibold text-red-400">{f.name}</div>
                    <div className="text-fg2">
                      {e.step.title} <span className="text-faint">({e.step.group})</span>
                    </div>
                    <div className="text-[11px] text-muted">{f.rootCause}</div>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- root cause */

interface Finding {
  object: string;
  layer: string;
  responsible: string;
  detail: string;
  debug: string[];
}

/** Walk every configured object down the layers and report where it diverges. */
export function analyse(d: Dbs): Finding[] {
  const out: Finding[] = [];
  const has = (db: DbName, k: string) => !!d[db]?.[k];
  const asic = (type: string) => Object.entries(d.ASIC_DB).filter(([k]) => k.startsWith(`ASIC_STATE:SAI_OBJECT_TYPE_${type}:`));
  for (const k of Object.keys(d.CONFIG_DB).filter((x) => x.startsWith("VLAN|"))) {
    const name = k.slice(5);
    const vid = name.slice(4);
    const base = { object: `VLAN ${vid}`, debug: [`sonic-db-cli APPL_DB keys VLAN_TABLE:${name}`, "sonic-db-cli ASIC_DB keys *VLAN:*", "asic-dump vlan"] };
    if (!has("APPL_DB", `VLAN_TABLE:${name}`)) out.push({ ...base, layer: "CONFIG_DB → APPL_DB", responsible: "vlanmgrd", detail: "In CONFIG_DB but vlanmgrd never published it." });
    else if (!asic("VLAN").some(([, r]) => r.SAI_VLAN_ATTR_VLAN_ID === vid)) out.push({ ...base, layer: "APPL_DB → ASIC_DB", responsible: "orchagent", detail: asic("VLAN").length ? "ASIC_DB has VLAN objects, but none with this VLAN_ID (orchagent translated it wrongly or failed)." : "orchagent did not create the SAI VLAN object." });
    else if (!has("HW_VLAN", vid)) out.push({ ...base, layer: "ASIC_DB → hardware", responsible: "syncd / SAI", detail: "The SAI object exists but the hardware VLAN table has no entry (SAI call failed)." });
  }
  for (const [k, r] of Object.entries(d.CONFIG_DB).filter(([x]) => x.startsWith("VLAN_MEMBER|"))) {
    const [, vlan, port] = k.split("|");
    const vid = vlan.slice(4);
    const base = { object: `${port} in VLAN ${vid} (${r.tagging_mode})`, debug: ["show vlan brief", "sonic-db-cli ASIC_DB keys *VLAN_MEMBER*", "asic-dump vlan"] };
    const appl = d.APPL_DB[`VLAN_MEMBER_TABLE:${vlan}:${port}`];
    const hw = d.HW_VLAN[`${vid}|${port}`];
    if (!appl) out.push({ ...base, layer: "CONFIG_DB → APPL_DB", responsible: "vlanmgrd", detail: "Membership never reached APPL_DB (VLAN not ready, or vlanmgrd failed)." });
    else if (!hw) out.push({ ...base, layer: "ASIC_DB → hardware", responsible: has("STATE_DB", `VLAN_MEMBER_TABLE|${vlan}|${port}`) ? "SDK (silent failure)" : "orchagent / syncd", detail: "No hardware membership: the ASIC's ingress VLAN filter will drop this port's frames even though the DBs say it is a member." });
    else if (hw.mode !== r.tagging_mode) out.push({ ...base, layer: "CONFIG_DB ≠ hardware", responsible: "orchagent (SAI translation)", detail: `CONFIG_DB says ${r.tagging_mode}, hardware is ${hw.mode}.` });
  }
  for (const [k, r] of Object.entries(d.CONFIG_DB).filter(([x]) => x.startsWith("PORT|") && x.split("|").length === 2)) {
    const p = k.slice(5);
    if (r.admin_status && d.HW_PORT[p] && d.HW_PORT[p].admin !== r.admin_status) out.push({ object: `${p} admin ${r.admin_status}`, layer: "CONFIG_DB ≠ hardware", responsible: "portmgrd / orchagent / syncd", detail: `Hardware port is ${d.HW_PORT[p].admin}.`, debug: ["show interface status", "asic-dump port"] });
  }
  for (const [k, r] of Object.entries(d.CONFIG_DB).filter(([x]) => x.startsWith("STATIC_ROUTE|"))) {
    const pfx = k.split("|")[2];
    const base = { object: `route ${pfx} via ${r.nexthop}`, debug: ["show ip route", "show ip arp", "asic-dump route"] };
    if (!d.DAEMON[`frr|rib|${pfx}`] || d.DAEMON[`frr|rib|${pfx}`].selected === "inactive") out.push({ ...base, layer: "CONFIG_DB → FRR", responsible: "zebra", detail: "Route inactive in FRR: next hop not on a connected subnet." });
    else if (!d.HW_ROUTE[pfx]) out.push({ ...base, layer: "APPL_DB → hardware", responsible: d.APPL_DB[`NEIGH_RESOLVE_TABLE:${d.APPL_DB[`ROUTE_TABLE:${pfx}`]?.ifname}:${r.nexthop}`] ? "neighbour resolution (no ARP reply yet)" : "orchagent / syncd", detail: "Route is selected in FRR but not in the hardware LPM table — RouteOrch is waiting for the next hop's neighbour, or programming failed." });
    else if (d.HW_ROUTE[pfx].action === "DROP") out.push({ ...base, layer: "CONFIG_DB ≠ hardware", responsible: "orchagent (SAI translation)", detail: "Hardware route has action DROP." });
  }
  for (const [k, r] of Object.entries(d.CONFIG_DB).filter(([x]) => x.startsWith("ACL_RULE|"))) {
    const rule = k.slice(9);
    const hw = Object.values(d.HW_ACL).find((x) => x.rule === rule);
    const base = { object: `ACL rule ${rule}`, debug: ["show ip access-lists", "asic-dump acl"] };
    if (!hw) out.push({ ...base, layer: "CONFIG_DB → TCAM", responsible: "AclOrch / syncd", detail: "Rule is not installed in the TCAM." });
    else if (hw.action !== r.PACKET_ACTION) out.push({ ...base, layer: "CONFIG_DB ≠ TCAM", responsible: "AclOrch (SAI translation)", detail: `CONFIG_DB action ${r.PACKET_ACTION}, TCAM action ${hw.action}.` });
  }
  return out;
}

export function RcaPage() {
  const live = useArch((s) => s.live);
  const events = useArch((s) => s.events);
  const faults = useArch((s) => s.faults);
  const vendor = useArch((s) => s.vendor);
  const findings = useMemo(() => analyse(live.dbs), [live]);
  const fired = [...new Set(events.flatMap((e) => (e.type === "step" && e.step.fault ? [e.step.fault] : [])))];
  const drops = events.filter((e) => e.type === "packet.result" && e.result.decision === "dropped").slice(-8).reverse();
  return (
    <Page>
      <p className="text-xs text-muted">
        Automatic consistency check of the live switch: every configured object is followed CONFIG_DB → APPL_DB → ASIC_DB → hardware tables, and the first layer where it diverges is reported with the daemon responsible. Injected faults and recent drops are correlated below.
      </p>
      <Section title={`Cross-layer findings (${findings.length})`}>
        {!findings.length ? (
          <Empty>All configured VLANs, memberships, ports, static routes and ACL rules are consistent from CONFIG_DB down to the hardware.</Empty>
        ) : (
          <div className="space-y-2">
            {findings.map((f, i) => (
              <div key={i} className="rounded border border-red-500/40 bg-red-500/5 p-2 text-xs" data-testid="rca-finding">
                <div className="flex flex-wrap gap-2">
                  <span className="font-semibold text-fg">{f.object}</span>
                  <span className="rounded bg-red-500/15 px-1 text-[10px] text-red-400">{f.layer}</span>
                  <span className="text-[11px] text-muted">responsible: {f.responsible}</span>
                </div>
                <div className="text-fg2">{f.detail}</div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {f.debug.map((c) => (
                    <code key={c} className="rounded bg-sunken px-1 text-[10.5px] text-code">
                      {c}
                    </code>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="Injected faults">
          {!faults.length && !fired.length ? (
            <Empty>No faults injected.</Empty>
          ) : (
            <ul className="space-y-2 text-xs">
              {[...new Set([...faults, ...fired])].map((id) => {
                const f = FAULT_BY_ID[id];
                return (
                  <li key={id}>
                    <span className="font-semibold text-red-400">{f.name}</span> <span className="text-[11px] text-muted">({faults.includes(id) ? "active" : "fired earlier"} · {compName(f.component, vendor)})</span>
                    <div className="text-fg2">{f.rootCause}</div>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
        <Section title="Recent drops">
          {!drops.length ? (
            <Empty>No dropped single packets recently.</Empty>
          ) : (
            <ul className="space-y-1 text-xs">
              {drops.map((e) =>
                e.type === "packet.result" ? (
                  <li key={e.seq} className="text-fg2">
                    <code className="text-code">{e.packetId}</code> {e.result.summary} — <span className="text-red-400">{e.result.dropReason}</span>
                  </li>
                ) : null,
              )}
            </ul>
          )}
        </Section>
      </div>
    </Page>
  );
}
