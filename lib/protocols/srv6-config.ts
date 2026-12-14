/**
 * SRv6 configuration (RFC 8986, RFC 9800 NEXT-CSID "uSID") as SONiC keeps it:
 *
 *  CONFIG_DB SRV6_MY_LOCATORS / SRV6_MY_SIDS -> bgpcfgd (managers_srv6.py; only the
 *  behaviours uN and uDT46) -> FRR `segment-routing srv6` (zebra locators, staticd SIDs).
 *  vtysh writes the FRR part directly and also knows uDT4, uDT6 and uA.
 *
 * Both parts are stored, as on the switch: deleting a CONFIG_DB row removes what bgpcfgd
 * had pushed. What the chip really has (installedSids) is derived from them: staticd only
 * installs a SID whose locator exists and shares its block, and whose VRF exists.
 */
import { Device } from "../models/device";
import { contains6, networkAddress6, normalizeIpv6, parseIpv6, sameSubnet6 } from "../models/ipv6";
import { featureState, peekFeatureState } from "../models/feature-state";
import { Route } from "../models/route";
import { vrfNames } from "../models/vrf";
import { logEvent } from "../control/syslog";

export const SRV6_KEY = "srv6";
export type Behavior = "uN" | "uA" | "uDT4" | "uDT6" | "uDT46";

export interface Locator {
  /** "fcbb:bbbb:1::/48" = block + node. */
  prefix: string;
  block: number;
  node: number;
  func: number;
  /** `behavior usid`: its SIDs are micro-SIDs (NEXT-CSID); without it they are the classic End, End.X, End.DT*. */
  usid?: boolean;
}

export interface StaticSid {
  locator: string;
  behavior: Behavior;
  vrf?: string;
  iface?: string;
  nexthop?: string;
}

type DbRow = Record<string, string>;
export interface Srv6State {
  /** CONFIG_DB rows as written: SRV6_MY_LOCATORS by name, SRV6_MY_SIDS by "locator|prefix". */
  db: { locators: Record<string, DbRow>; sids: Record<string, DbRow> };
  /** FRR running configuration. */
  locators: Record<string, Locator>;
  sids: Record<string, StaticSid>;
  source?: string;
}

const empty = (): Srv6State => ({ db: { locators: {}, sids: {} }, locators: {}, sids: {} });
export const srv6State = (d: Device): Srv6State => peekFeatureState<Srv6State>(d, SRV6_KEY) ?? empty();

/** Change the state; a switch without any SRv6 configuration keeps no state. */
export function editSrv6<T>(d: Device, fn: (s: Srv6State) => T): T {
  const s = featureState(d, SRV6_KEY, empty);
  const r = fn(s);
  if (!s.source && [s.locators, s.sids, s.db.locators, s.db.sids].every((x) => !Object.keys(x).length)) delete d.config.features![SRV6_KEY];
  return r;
}

export const splitPrefix = (p: string): [string, number] => [p.split("/")[0], Number(p.split("/")[1])];

/** "X:X::X:X/M" in canonical form with the host bits cleared, or undefined. */
export function parsePrefix6(text: string): string | undefined {
  const [addr, len, more] = text.split("/");
  if (more !== undefined || !/^\d{1,3}$/.test(len ?? "") || Number(len) > 128 || parseIpv6(addr) === null) return undefined;
  return `${networkAddress6(addr, Number(len))}/${Number(len)}`;
}

// --- FRR ---------------------------------------------------------------------------

/** zebra locator_prefix (zebra_srv6_vty.c): resolve the lengths; a string is its error message. */
export function locatorLengths(prefix: string, block?: number, node?: number, func?: number): { block: number; node: number; func: number } | string {
  const len = splitPrefix(prefix)[1];
  const f = func || 16;
  const n = node ?? (block === undefined ? 24 : len - block);
  const b = block ?? len - n;
  if (b + n !== len) return `% block-len + node-len must be equal to the selected prefix length ${len}`;
  if (len + f > 128) return `% prefix-len + function-len + arg-len (${len + f}) cannot be greater than 128`;
  if (f > 20) return "% currently func_bit_len > 20 is not supported";
  return { block: b, node: n, func: f };
}

/** The `segment-routing` part of `show running-config`: zebra's lines (locators), then staticd's (static-sids), in one block. */
export function srv6RunningConfig(d: Device): string[] {
  const s = srv6State(d);
  const out: string[] = [];
  if (s.source) out.push("  encapsulation", `   source-address ${s.source}`, "  exit", "  !");
  const locs = Object.entries(s.locators);
  if (locs.length) {
    out.push("  locators");
    for (const [name, l] of locs) {
      out.push(`   locator ${name}`, `    prefix ${l.prefix} block-len ${l.block} node-len ${l.node} func-bits ${l.func}`);
      if (l.usid) out.push("    behavior usid");
      out.push("   exit", "   !");
    }
    out.push("  exit", "  !");
  }
  const sids = Object.entries(s.sids);
  if (sids.length) out.push("  static-sids", ...sids.map(([p, x]) => `   ${sidCommand(p, x)}`), "  exit", "  !");
  return out.length ? ["segment-routing", " srv6", ...out, " exit", " !", "exit", "!"] : [];
}

export function sidCommand(prefix: string, s: StaticSid): string {
  const arg = s.behavior === "uA" ? ` interface ${s.iface}${s.nexthop ? ` nexthop ${s.nexthop}` : ""}` : s.vrf ? ` vrf ${s.vrf}` : "";
  return `sid ${prefix} locator ${s.locator} behavior ${s.behavior}${arg}`;
}

/** The part of `ip route <prefix> …` after the prefix. */
export const srv6RouteText = (r: Route) => `sr0${r.distance !== undefined && r.distance !== 1 ? ` ${r.distance}` : ""} segments ${r.srv6!.segments.join("/")}${r.vrf ? " nexthop-vrf default" : ""}`;

// --- bgpcfgd (managers_srv6.py) ------------------------------------------------------

type Log = (severity: "WARNING" | "ERR", program: string, message: string) => void;
const logger = (d: Device, now: number): Log => (severity, program, message) => logEvent(d, now, severity, program, message);

function pushLocator(s: Srv6State, name: string, log: Log): void {
  const row = s.db.locators[name];
  const n = (f: string, dflt: number) => Number(row[f] ?? dflt);
  const [block, node] = [n("block_len", 32), n("node_len", 16)];
  const prefix = parsePrefix6(`${(row.prefix ?? "").toLowerCase()}/${block + node}`);
  const lengths = prefix === undefined ? "% Unknown command" : locatorLengths(prefix, block, node, n("func_len", 16));
  if (typeof lengths === "string") return log("ERR", "bgp#bgpcfgd", `ConfigMgr::commit(): can't push configuration of locator '${name}' to FRR: ${lengths}`);
  s.locators[name] = { prefix: prefix!, ...lengths, usid: true };
  // SIDs that were waiting for this locator.
  for (const key of Object.keys(s.db.sids)) if (key.split("|")[0] === name && !s.sids[key.split("|")[1].toLowerCase()]) pushSid(s, key, log);
}

function pushSid(s: Srv6State, key: string, log: Log): void {
  const [name, raw] = key.split("|");
  const row = s.db.sids[key];
  const about = `${key} | ${JSON.stringify(row)}`;
  const prefix = parsePrefix6(raw.toLowerCase());
  const bad = (why: string) => log("ERR", "bgp#bgpcfgd", why);
  if (!row.decap_dscp_mode) log("ERR", "swss#orchagent", `:- addMySidCfgCacheEntry: MySID entry ${raw} doesn't have mandatory decap_dscp_mode configuration`);
  const loc = s.locators[name];
  if (!loc || !s.db.locators[name]) return log("WARNING", "bgp#bgpcfgd", `Found a SRv6 SID config entry with a locator that does not exist yet: ${about}`);
  if (!prefix || !contains6(...splitPrefix(loc.prefix), prefix.split("/")[0]) || splitPrefix(prefix)[1] < splitPrefix(loc.prefix)[1])
    return bad(`Found a SRv6 SID config entry that does not match the locator prefix: ${about}; locator ${loc.prefix}`);
  if (!row.action) return bad(`Found a SRv6 SID config entry that does not specify action: ${about}`);
  if (row.action !== "uN" && row.action !== "uDT46") return bad(`Found a SRv6 SID config entry associated with unsupported action: ${about}`);
  const vrf = row.decap_vrf && row.decap_vrf !== "default" ? row.decap_vrf : undefined;
  // FRR's `behavior uDT46` has no form without a VRF, and bgpcfgd leaves out "vrf default".
  if (row.action === "uDT46" ? !vrf : vrf) return bad(`ConfigMgr::commit(): can't push configuration to FRR: sid ${prefix} locator ${name} behavior ${row.action}${vrf ? ` vrf ${vrf}` : ""}: % ${vrf ? "Unknown command" : "Command incomplete"}`);
  s.sids[prefix] = { locator: name, behavior: row.action, ...(vrf ? { vrf } : {}) };
}

/** A CONFIG_DB row was written (`row`) or deleted (undefined). */
export function srv6ConfigDbChanged(d: Device, table: "locators" | "sids", key: string, row: DbRow | undefined, now: number): void {
  const log = logger(d, now);
  editSrv6(d, (s) => {
    const old = s.db[table][key];
    if (row) {
      s.db[table][key] = row;
      return table === "locators" ? pushLocator(s, key, log) : pushSid(s, key, log);
    }
    if (!old) return;
    delete s.db[table][key];
    if (table === "locators") delete s.locators[key];
    else {
      const prefix = parsePrefix6(key.split("|")[1]?.toLowerCase() ?? "");
      if (prefix && s.sids[prefix]?.locator === key.split("|")[0]) delete s.sids[prefix];
      else log("WARNING", "bgp#bgpcfgd", `Encountered a config deletion with a SRv6 SID that does not exist: ${key}`);
    }
  });
}

// --- what staticd, fpmsyncd and orchagent make of it -----------------------------------

const CLASSIC: Record<Behavior, string> = { uN: "end", uA: "end.x", uDT4: "end.dt4", uDT6: "end.dt6", uDT46: "end.dt46" };

export interface MySid {
  prefix: string;
  addr: string;
  block: number;
  node: number;
  func: number;
  /** block + node + func: the length the chip matches. */
  len: number;
  behavior: Behavior;
  /** Action name in APPL_DB: un, udt46 … or end, end.dt46 … */
  action: string;
  usid: boolean;
  vrf?: string;
  iface?: string;
  nexthop?: string;
  /** CONFIG_DB decap_dscp_mode; undefined = not configured there (no decapsulation tunnel in the chip). */
  dscp?: "uniform" | "pipe";
  /** uA: orchagent waits until the neighbour is resolved. */
  pending?: boolean;
}

/** APPL_DB / orchagent key: "block:node:func:arg:address". */
export const mySidKey = (s: MySid) => `${s.block}:${s.node}:${s.func}:0:${s.addr}`;

export function mySids(d: Device): MySid[] {
  const s = srv6State(d);
  const vrfs = vrfNames(d);
  return Object.entries(s.sids).flatMap(([prefix, x]) => {
    const loc = s.locators[x.locator];
    const [addr, len] = splitPrefix(prefix);
    if (!loc?.block || len < loc.block || !sameSubnet6(addr, loc.prefix.split("/")[0], loc.block)) return [];
    // A SID outside the locator's node part (uSID local block) has a function only.
    const node = contains6(...splitPrefix(loc.prefix), addr) && len >= loc.block + loc.node ? loc.node : 0;
    if (x.vrf && !vrfs.includes(x.vrf)) return [];
    const egress = x.iface ? d.interfaces.find((i) => i.name === x.iface) : undefined;
    if (x.behavior === "uA" && !egress) return [];
    const row = s.db.sids[`${x.locator}|${prefix}`] ?? Object.entries(s.db.sids).find(([k]) => k.startsWith(`${x.locator}|`) && parsePrefix6(k.split("|")[1]) === prefix)?.[1];
    const nh = x.nexthop && normalizeIpv6(x.nexthop);
    return [
      {
        prefix, addr, block: loc.block, node, func: len - loc.block - node, len, behavior: x.behavior, usid: !!loc.usid,
        action: loc.usid ? x.behavior.toLowerCase() : CLASSIC[x.behavior],
        ...(x.vrf ? { vrf: x.vrf } : {}),
        ...(x.iface ? { iface: x.iface } : {}),
        ...(nh ? { nexthop: nh } : {}),
        ...(row?.decap_dscp_mode === "uniform" || row?.decap_dscp_mode === "pipe" ? { dscp: row.decap_dscp_mode } : {}),
        ...(x.behavior === "uA" && !d.ndpTable?.some((n) => n.interfaceId === egress!.id && n.ip === nh && n.state === "reachable") ? { pending: true } : {}),
      },
    ];
  });
}

/** The entry that matches a destination address: the longest one. */
export function matchSid(d: Device, dst: string): MySid | undefined {
  if (!peekFeatureState(d, SRV6_KEY)) return undefined;
  return mySids(d)
    .filter((s) => !s.pending && contains6(s.addr, s.len, dst))
    .sort((a, b) => b.len - a.len)[0];
}
