"use client";
/**
 * The SONiC databases of a switch: browse the tables, see what the last change did in every
 * database, and which entries the last packet used. All of it is projected from the live
 * device (lib/sonicdb), the same data `redis-cli` and `sonic-db-cli` show in the terminal.
 */
import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, Database, Search } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { Device } from "@/lib/models/device";
import { isSonicDevice } from "@/lib/sonicdb/config-db";
import { keyspace } from "@/lib/sonicdb/project";
import { DbName, DBS } from "@/lib/sonicdb/schema";
import { entriesUsed, propagation } from "@/lib/sonicdb/explain";
import { chipTables, kernelTables } from "@/lib/sonicdb/tables";
import { Empty, TabBar } from "@/components/ui/kit";

/** Redis databases, and the two places outside Redis that hold forwarding state. */
type Source = DbName | "Linux kernel" | "Switching chip";
const ABOUT: Record<Source, string> = {
  CONFIG_DB: "What you configured",
  APPL_DB: "What the applications want programmed (routes, neighbours, VLANs)",
  ASIC_DB: "The SAI objects syncd writes into the chip",
  STATE_DB: "Operational state reported back",
  COUNTERS_DB: "Counters read from the chip",
  FLEX_COUNTER_DB: "Which counters are polled, and how often",
  "Linux kernel": "Not a database: the tables of the switch's own network stack",
  "Switching chip": "Not a database: the simulated chip's own tables. Packets are looked up here and never in Redis",
};
const ORDER: DbName[] = ["CONFIG_DB", "APPL_DB", "ASIC_DB", "STATE_DB", "COUNTERS_DB", "FLEX_COUNTER_DB"];
const MAX_ROWS = 300;
const rowsOf = (d: Device, s: Source) => (s === "Linux kernel" ? kernelTables(d) : s === "Switching chip" ? chipTables(d) : keyspace(d, s));

export function DatabaseExplorer() {
  const devices = useLabStore((s) => s.network.devices);
  const selectedId = useLabStore((s) => s.selectedDeviceId);
  const switches = Object.values(devices).filter(isSonicDevice);
  const [pick, setPick] = useState<string>();
  const [view, setView] = useState<"tables" | "change" | "packet">("tables");
  const device = switches.find((d) => d.id === selectedId) ?? switches.find((d) => d.id === pick) ?? switches[0];
  if (!device) return <Empty icon={<Database size={26} />} title="No SONiC switch in this lab">Add a switch to see its databases.</Empty>;
  return (
    <div className="flex h-full flex-col" data-testid="db-explorer">
      <TabBar<"tables" | "change" | "packet">
        label="Database views"
        value={view}
        onChange={setView}
        tabs={[
          { id: "tables", label: "Tables" },
          { id: "change", label: "What a change did" },
          { id: "packet", label: "Used by the last packet" },
        ]}
        right={
          <select
            value={device.id}
            onChange={(e) => {
              setPick(e.target.value);
              useLabStore.getState().selectDevice(e.target.value);
            }}
            className="max-w-[9rem] rounded border border-edge bg-panel-2 px-1.5 py-1 text-[11px] text-fg"
            aria-label="Switch"
          >
            {switches.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        }
      />
      {view === "tables" ? <Tables device={device} /> : view === "change" ? <Change deviceId={device.id} /> : <LastPacket device={device} />}
    </div>
  );
}

const FRESH_MS = 20_000;
type Op = "added" | "modified" | "removed";

/** Entries that changed in the last seconds while this table was open. */
function useRecent(id: string, rows: Map<string, Record<string, string>>): Map<string, Op> {
  const before = useRef({ id, rows });
  const [recent, setRecent] = useState<Map<string, { op: Op; until: number }>>(new Map());
  useEffect(() => {
    const was = before.current;
    before.current = { id, rows };
    if (was.id !== id) return setRecent(new Map());
    const now = Date.now();
    const found: [string, { op: Op; until: number }][] = [];
    for (const [k, v] of rows) {
      const o = was.rows.get(k);
      if (!o) found.push([k, { op: "added", until: now + FRESH_MS }]);
      else if (JSON.stringify(o) !== JSON.stringify(v)) found.push([k, { op: "modified", until: now + FRESH_MS }]);
    }
    for (const k of was.rows.keys()) if (!rows.has(k)) found.push([k, { op: "removed", until: now + FRESH_MS }]);
    if (found.length) setRecent((r) => new Map([...r, ...found]));
  }, [id, rows]);
  useEffect(() => {
    if (!recent.size) return;
    const t = setTimeout(() => setRecent((r) => new Map([...r].filter(([, x]) => x.until > Date.now()))), Math.max(200, Math.min(...[...recent.values()].map((x) => x.until)) - Date.now() + 50));
    return () => clearTimeout(t);
  }, [recent]);
  return useMemo(() => new Map([...recent].map(([k, x]) => [k, x.op])), [recent]);
}

function Tables({ device }: { device: Device }) {
  const [db, setDb] = useState<Source>("CONFIG_DB");
  const [table, setTable] = useState("");
  const [query, setQuery] = useState("");
  const [field, setField] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const current = useDeferredValue(device);
  const ks = useMemo(() => rowsOf(current, db), [current, db]);
  const all = useRecent(`${device.id}|${db}`, ks);
  const separator = DBS.find((d) => d.name === db)?.separator ?? "|";
  const tableOf = (k: string) => (db === "ASIC_DB" && k.startsWith("ASIC_STATE:") ? k.split(":")[1].replace("SAI_OBJECT_TYPE_", "") : k.split(separator)[0]);
  const tables = useMemo(() => {
    const n = new Map<string, number>();
    for (const k of ks.keys()) n.set(tableOf(k), (n.get(tableOf(k)) ?? 0) + 1);
    return [...n].sort(([a], [b]) => a.localeCompare(b));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ks]);
  // Counters change all the time: marking them would mark everything.
  const recent = db === "COUNTERS_DB" ? new Map([...all].filter(([, op]) => op !== "modified")) : all;
  const inTable = [...ks, ...[...recent].filter(([k, op]) => op === "removed" && !ks.has(k)).map(([k]) => [k, {}] as [string, Record<string, string>])].filter(([k]) => !table || tableOf(k) === table);
  const fields = table ? [...new Set(inTable.flatMap(([, v]) => Object.keys(v)))].sort() : [];
  const q = query.trim().toLowerCase();
  const rows = inTable.filter(([k, v]) => (!field || v[field] !== undefined) && (!q || k.toLowerCase().includes(q) || Object.entries(v).some(([f, x]) => (!field || f === field) && `${f}=${x}`.toLowerCase().includes(q))));
  const copy = (k: string, text: string) => navigator.clipboard.writeText(text).then(() => (setCopied(k), setTimeout(() => setCopied(null), 1500)));
  const pick = "max-w-[12rem] rounded border border-edge bg-panel-2 px-1.5 py-1 font-mono text-fg";
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge p-2 text-[11px]">
        <select value={db} onChange={(e) => (setDb(e.target.value as Source), setTable(""), setField(""), setOpen(null))} className={pick} aria-label="Database">
          <optgroup label="Redis databases">
            {ORDER.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </optgroup>
          <optgroup label="Outside Redis">
            <option>Linux kernel</option>
            <option>Switching chip</option>
          </optgroup>
        </select>
        <select value={table} onChange={(e) => (setTable(e.target.value), setField(""))} className={pick} aria-label="Table">
          <option value="">all tables ({ks.size})</option>
          {tables.map(([t, n]) => (
            <option key={t} value={t}>
              {t} ({n})
            </option>
          ))}
        </select>
        {fields.length > 0 && (
          <select value={field} onChange={(e) => setField(e.target.value)} className={pick} aria-label="Field">
            <option value="">all fields</option>
            {fields.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        )}
        <label className="relative min-w-[8rem] flex-1">
          <Search size={12} className="absolute left-2 top-[7px] text-faint" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search keys and values" aria-label="Search keys and values" className="w-full rounded border border-edge bg-panel-2 py-1 pl-6 pr-2 text-fg" />
        </label>
      </div>
      <p className="px-2.5 py-1.5 text-[11px] text-muted">{ABOUT[db]}.</p>
      <div className="min-h-0 flex-1 overflow-auto">
        {!rows.length && <p className="p-3 text-xs text-muted">{ks.size ? "Nothing matches." : `${db} has no entries yet.`}</p>}
        <table className="w-full table-fixed text-left font-mono text-[11px]">
          <tbody>
            {rows.slice(0, MAX_ROWS).map(([k, v]) => {
              const op = recent.get(k);
              const on = open === k;
              const entries = Object.entries(v).filter(([f]) => !field || f === field);
              return (
                <Fragment key={k}>
                  <tr className={`border-b border-edge/50 ${op ? `border-l-2 ${OP[op].split(" ")[0]} bg-panel-2` : ""}`}>
                    <td className="w-[45%] p-0 align-top">
                      <button onClick={() => setOpen(on ? null : k)} aria-expanded={on} title={k} className="flex w-full items-center gap-1 py-1 pl-1 pr-2 text-left hover:bg-panel-3">
                        <ChevronRight size={11} className={`shrink-0 text-faint ${on ? "rotate-90" : ""}`} />
                        <span className={`min-w-0 ${on ? "break-all" : "truncate"} ${op === "removed" ? "text-muted line-through" : "text-accent-2"}`}>{k}</span>
                        {op && <span className={`ml-auto shrink-0 font-sans text-[10px] ${OP[op].split(" ")[1]}`}>{op}</span>}
                      </button>
                    </td>
                    <td className="truncate py-1 pr-2 align-top text-fg2" title={entries.map(([f, x]) => `${f}=${x}`).join("  ")}>
                      {!on && entries.map(([f, x]) => (field ? x : `${f}=${x}`)).join("  ")}
                    </td>
                  </tr>
                  {on && (
                    <tr className="border-b border-edge/50 bg-panel-2">
                      <td colSpan={2} className="px-5 py-1.5">
                        <dl>
                          {entries.map(([f, x]) => (
                            <div key={f} className="flex gap-3">
                              <dt className="w-40 shrink-0 break-all text-muted">{f}</dt>
                              <dd className="min-w-0 break-all text-fg">{x}</dd>
                            </div>
                          ))}
                        </dl>
                        <button className="mt-1 flex items-center gap-1 rounded font-sans text-muted hover:text-fg" onClick={() => copy(k, JSON.stringify({ [k]: v }, null, 2))}>
                          <Copy size={11} /> {copied === k ? "Copied" : "Copy entry"}
                        </button>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {rows.length > MAX_ROWS && <p className="p-2 text-[11px] text-muted">{rows.length - MAX_ROWS} more entries. Choose a table or search to narrow it down.</p>}
      </div>
    </>
  );
}

const OP = { added: "border-l-ok text-green-300", modified: "border-l-warn text-amber-300", removed: "border-l-danger text-red-300" } as const;

/** Every undo step is a change: compare the databases before and after it. */
function Change({ deviceId }: { deviceId: string }) {
  const past = useLabStore((s) => s.past);
  const network = useLabStore((s) => s.network);
  const [back, setBack] = useState(0);
  // Only the steps that touched this switch's databases.
  const steps = useMemo(() => {
    const states = [...past, network];
    const out: { rows: ReturnType<typeof propagation> }[] = [];
    for (let i = states.length - 1; i > 0 && out.length < 15; i--) {
      const [a, b] = [states[i - 1].devices[deviceId], states[i].devices[deviceId]];
      if (!a || !b) continue;
      const rows = propagation(a, b);
      if (rows.some((r) => r.db === "CONFIG_DB" || r.db === "APPL_DB")) out.push({ rows });
    }
    return out;
    // the live network ticks; the steps only change with `past`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [past, deviceId]);
  const step = steps[Math.min(back, steps.length - 1)];
  if (!step) return <Empty title="No change recorded for this switch yet">Configure something, such as a VLAN or an IP address, and see here what it adds in every database.</Empty>;
  const at = Math.min(back, steps.length - 1);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-2.5">
      <div className="mb-2 flex items-center gap-1 text-[11px] text-muted">
        <button className="rounded p-1 hover:bg-panel-3 disabled:opacity-40" onClick={() => setBack(at + 1)} disabled={at >= steps.length - 1} aria-label="Older change">
          <ChevronLeft size={14} />
        </button>
        {at === 0 ? "Latest change" : `${at} change${at === 1 ? "" : "s"} earlier`}
        <button className="rounded p-1 hover:bg-panel-3 disabled:opacity-40" onClick={() => setBack(at - 1)} disabled={at === 0} aria-label="Newer change">
          <ChevronRight size={14} />
        </button>
      </div>
      {ORDER.slice(0, 4).map((db) => {
        const rows = step.rows.filter((r) => r.db === db);
        return (
          <section key={db} className="mb-3">
            <h3 className="text-[11px] font-semibold text-fg">
              {db} <span className="font-normal text-muted">{rows.length ? `${rows.length} entr${rows.length === 1 ? "y" : "ies"}` : "not affected"}</span>
            </h3>
            {rows.slice(0, 60).map((r) => (
              <div key={r.key} className={`mt-1 border-l-2 bg-panel-2 px-2 py-1 font-mono text-[10.5px] ${OP[r.op]}`}>
                <span className="mr-1.5 font-sans text-[10px]">{r.op}</span>
                <span className="break-all text-fg">{r.key}</span>
                {r.fields.map((f) => (
                  <div key={f.field} className="break-all pl-3 text-fg2">
                    <span className="text-muted">{f.field}</span>: {f.before !== undefined && <span className="text-faint line-through">{f.before}</span>} {f.after}
                  </div>
                ))}
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function LastPacket({ device }: { device: Device }) {
  const events = useLabStore((s) => s.events);
  const uses = useMemo(() => entriesUsed(device, events), [device, events]);
  if (!uses.length) return <Empty title={`The last command sent nothing through ${device.name}`}>Run a ping across this switch to see which table entries forwarded it.</Empty>;
  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2.5">
      <p className="rounded-md border border-edge bg-panel-2 p-2 text-[11px] leading-relaxed text-muted">
        A real chip does not read a database for each packet. Software put the routes and neighbours below into APPL_DB, then ASIC_DB, then the chip&apos;s own tables. The packet is looked up only in the chip.
      </p>
      {uses.map((u) => (
        <div key={u.title} className="rounded-md border border-edge bg-panel-2 p-2 text-[11px]">
          <div className="font-semibold text-fg">{u.title}</div>
          <dl className="mt-1 space-y-1">
            {u.where.map((w) => (
              <div key={w.name}>
                <dt className="text-muted">{w.name}</dt>
                <dd className="break-all font-mono text-[10.5px] text-fg2">{w.entry ?? "no entry"}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}

