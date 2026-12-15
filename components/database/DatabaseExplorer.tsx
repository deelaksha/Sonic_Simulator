"use client";
/**
 * The SONiC databases of a switch: browse the tables, see what the last change did in every
 * database, and which entries the last packet used. All of it is projected from the live
 * device (lib/sonicdb), the same data `redis-cli` and `sonic-db-cli` show in the terminal.
 */
import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, Database, Search } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { useLabSlowly } from "@/lib/store/use-lab-slowly";
import { Device } from "@/lib/models/device";
import { isSonicDevice } from "@/lib/sonicdb/config-db";
import { DbName, DBS } from "@/lib/sonicdb/schema";
import { entriesUsed, Place, placeRows } from "@/lib/sonicdb/explain";
import { objectNames } from "@/lib/sonicdb/flow";
import { Empty, IconButton, TabBar } from "@/components/ui/kit";
import { ChangeFlow, OP, WithNames } from "./ChangeFlow";

const ABOUT: Record<Place, string> = {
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
/** The databases a change goes through, as tabs; the others are in a list next to them. */
const MAIN: Place[] = ["CONFIG_DB", "APPL_DB", "ASIC_DB", "STATE_DB"];
const OTHER: Place[] = ["COUNTERS_DB", "FLEX_COUNTER_DB", "Linux kernel", "Switching chip"];
/** Plain words for the tables a beginner meets first. */
const TABLE_HELP: Record<string, string> = {
  DEVICE_METADATA: "The switch itself: host name, MAC address, platform",
  PORT: "Front-panel ports: speed, MTU, admin state",
  PORT_TABLE: "Front-panel ports: speed, MTU, admin state",
  PORTCHANNEL: "Link aggregation groups (LACP): several ports used as one link",
  PORTCHANNEL_MEMBER: "Which ports belong to which port channel",
  LAG_TABLE: "Link aggregation groups (LACP): several ports used as one link",
  VLAN: "Virtual LANs: separate layer-2 networks on the same switch",
  VLAN_TABLE: "Virtual LANs: separate layer-2 networks on the same switch",
  VLAN_MEMBER: "Which ports are in which VLAN, tagged (trunk) or untagged (access)",
  VLAN_MEMBER_TABLE: "Which ports are in which VLAN, tagged (trunk) or untagged (access)",
  VLAN_INTERFACE: "IP addresses of VLAN interfaces (SVIs), the gateway of a VLAN",
  INTERFACE: "IP addresses of routed ports",
  INTF_TABLE: "IP addresses of routed ports and VLAN interfaces",
  LOOPBACK_INTERFACE: "IP addresses of loopback interfaces, always up",
  MGMT_INTERFACE: "The IP address of the out-of-band management port",
  STATIC_ROUTE: "Routes you typed in",
  ROUTE_TABLE: "Routes the routing software chose, waiting to be programmed into the chip",
  NEIGH_TABLE: "IP address to MAC address of directly connected neighbours (from ARP or ND)",
  FDB_TABLE: "MAC addresses learned on ports, per VLAN: where to send a frame",
  ACL_TABLE: "Access lists: sets of rules that allow or drop traffic",
  ACL_RULE: "One rule of an access list",
  BGP_NEIGHBOR: "BGP peers",
  LLDP_ENTRY_TABLE: "Neighbours discovered with LLDP",
  ROUTE_ENTRY: "A route in the chip: destination prefix to next hop",
  NEIGHBOR_ENTRY: "A neighbour in the chip: IP address to MAC address",
  FDB_ENTRY: "A MAC address in the chip's forwarding table",
  NEXT_HOP: "Where a route sends packets: a neighbour on a router interface",
  ROUTER_INTERFACE: "A layer-3 interface in the chip (a routed port or a VLAN interface)",
  VIRTUAL_ROUTER: "A routing table in the chip (the default one, or a VRF)",
  HOSTIF: "The Linux network device of a port, so the CPU can send and receive",
  SWITCH: "The switching chip itself",
};
const MAX_ROWS = 300;
const OID = /oid:0x[0-9a-f]+/g;

/** `change`: a configuration change to show first. */
export function DatabaseExplorer({ change }: { change?: { id: number } }) {
  const devices = useLabSlowly((s) => s.network.devices);
  const selectedId = useLabStore((s) => s.selectedDeviceId);
  const switches = Object.values(devices).filter(isSonicDevice);
  const [pick, setPick] = useState<string>();
  const [view, setView] = useState<"tables" | "change" | "packet">(change ? "change" : "tables");
  useEffect(() => void (change && setView("change")), [change]);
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
      {view === "tables" ? <Tables device={device} /> : view === "change" ? <Change device={device} asked={change} /> : <LastPacket device={device} />}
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
  const [db, setDb] = useState<Place>("CONFIG_DB");
  const [table, setTable] = useState("");
  const [query, setQuery] = useState("");
  const [field, setField] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const current = useDeferredValue(device);
  const events = useLabStore((s) => s.events);
  /** Keys of the entries the last command's packets were forwarded with. */
  const used = useMemo(() => new Set(entriesUsed(current, events).flatMap((u) => u.where.map((w) => w.entry).filter((x): x is string => !!x))), [current, events]);
  const ks = useMemo(() => placeRows(current, db), [current, db]);
  const names = useMemo(() => (db === "ASIC_DB" || db === "COUNTERS_DB" || db === "FLEX_COUNTER_DB" ? objectNames(current) : new Map<string, string>()), [current, db]);
  /** Choosing an object ID goes to the object. */
  const follow = (id: string) => {
    const key = [...placeRows(current, "ASIC_DB").keys()].find((k) => k.endsWith(`:${id}`));
    if (!key) return;
    setDb("ASIC_DB");
    setTable("");
    setField("");
    setQuery(id);
    setOpen(key);
  };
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
  const rows = inTable.filter(([k, v]) => (!field || v[field] !== undefined) && (!q || k.toLowerCase().includes(q) || [k, ...Object.values(v)].some((x) => (x.match(OID) ?? []).some((i) => names.get(i)?.toLowerCase().includes(q))) || Object.entries(v).some(([f, x]) => (!field || f === field) && `${f}=${x}`.toLowerCase().includes(q))));
  const copy = (k: string, text: string) => navigator.clipboard.writeText(text).then(() => (setCopied(k), setTimeout(() => setCopied(null), 1500)));
  const pick = "max-w-[12rem] rounded border border-edge bg-panel-2 px-1.5 py-1 font-mono text-fg";
  const choose = (d: Place) => (setDb(d), setTable(""), setField(""), setOpen(null));
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 border-b border-edge p-2 text-[11px]">
        <div role="tablist" aria-label="Database" className="flex shrink-0 overflow-hidden rounded border border-edge">
          {MAIN.map((d) => (
            <button key={d} role="tab" aria-selected={db === d} title={ABOUT[d]} onClick={() => choose(d)} className={`px-2 py-1 font-mono ${db === d ? "bg-accent-2/15 text-accent-2" : "bg-panel-2 text-muted hover:text-fg"}`}>
              {d}
            </button>
          ))}
        </div>
        <select value={OTHER.includes(db) ? db : ""} onChange={(e) => e.target.value && choose(e.target.value as Place)} className={`${pick} ${OTHER.includes(db) ? "!border-accent-2/60" : ""}`} aria-label="Other databases">
          <option value="">more…</option>
          <optgroup label="Redis databases">
            <option>COUNTERS_DB</option>
            <option>FLEX_COUNTER_DB</option>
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
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search keys, values and names" aria-label="Search keys and values" className="w-full rounded border border-edge bg-panel-2 py-1 pl-6 pr-2 text-fg" />
        </label>
      </div>
      <p className="px-2.5 py-1.5 text-[11px] text-muted">
        {ABOUT[db]}.{table && TABLE_HELP[table] && <span className="text-fg2"> {table}: {TABLE_HELP[table]}.</span>}
        {used.size > 0 && rows.some(([k]) => used.has(k)) && <span className="ml-1 text-accent-2">Marked: used by the last packet.</span>}
      </p>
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
                  <tr className={`border-b border-edge/50 ${op ? `border-l-2 ${OP[op].split(" ")[0]} bg-panel-2` : used.has(k) ? "border-l-2 border-l-accent-2 bg-accent-2/5" : ""}`}>
                    <td className="w-[45%] p-0 align-top">
                      <button onClick={() => setOpen(on ? null : k)} aria-expanded={on} title={k} className="flex w-full items-center gap-1 py-1 pl-1 pr-2 text-left hover:bg-panel-3">
                        <ChevronRight size={11} className={`shrink-0 text-faint ${on ? "rotate-90" : ""}`} />
                        <span className={`min-w-0 ${on ? "break-all" : "truncate"} ${op === "removed" ? "text-muted line-through" : "text-accent-2"}`}>
                          <WithNames text={k} names={names} />
                        </span>
                        {used.has(k) && !op && <span className="ml-auto shrink-0 rounded-sm bg-accent-2/15 px-1 font-sans text-[10px] text-accent-2" title="The last packet was forwarded with this entry">used</span>}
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
                        {TABLE_HELP[tableOf(k)] && <p className="mb-1 font-sans text-muted">{TABLE_HELP[tableOf(k)]}.</p>}
                        <dl>
                          {entries.map(([f, x]) => (
                            <div key={f} className="flex gap-3">
                              <dt className="w-40 shrink-0 break-all text-muted">{f}</dt>
                              <dd className="min-w-0 break-all text-fg">
                                <WithNames text={x} names={names} onFollow={follow} />
                              </dd>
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

/** The commands that changed this switch, and the way of each through SONiC. */
function Change({ device, asked }: { device: Device; asked?: { id: number } }) {
  const all = useLabStore((s) => s.configChanges);
  const changes = useMemo(() => all.filter((c) => c.deviceId === device.id && c.effects).reverse(), [all, device.id]);
  const [picked, setPicked] = useState<number | undefined>(asked?.id);
  useEffect(() => setPicked(asked?.id), [asked]);
  const at = Math.max(0, changes.findIndex((c) => c.id === picked));
  const change = changes[at];
  if (!change) return <Empty title="No change recorded for this switch yet">Configure something, such as a VLAN or an IP address, and follow it from the command to the chip.</Empty>;
  const go = (i: number) => setPicked(i === 0 ? undefined : changes[i]?.id); // the newest: keep following
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-edge p-2 text-[11px]">
        <IconButton label="Older change" onClick={() => go(at + 1)} disabled={at >= changes.length - 1} className="!h-7">
          <ChevronLeft size={14} />
        </IconButton>
        <select value={change.id} onChange={(e) => go(changes.findIndex((c) => c.id === Number(e.target.value)))} aria-label="Change" className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-1.5 py-1 font-mono text-fg">
          {changes.map((c) => (
            <option key={c.id} value={c.id}>
              {new Date(c.ts).toLocaleTimeString()} {c.command}
            </option>
          ))}
        </select>
        <IconButton label="Newer change" onClick={() => go(at - 1)} disabled={at === 0} className="!h-7">
          <ChevronRight size={14} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-2.5" tabIndex={0} role="region" aria-label="The way of this change">
        <ChangeFlow key={change.id} change={change} device={device} />
      </div>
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

