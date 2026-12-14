/**
 * `show isis …` in FRR 10.3's layout (isisd/isisd.c, isis_adjacency.c
 * isis_adj_print_vty, isis_circuit.c isis_circuit_print_vty, isis_lsp.c
 * lsp_print_vty, isis_spf.c isis_print_paths). Everything is read from the
 * running daemon; without a `router isis` instance FRR prints nothing.
 */
import { Device } from "../models/device";
import { frrUptime } from "../commands/sonic/frr-route";
import { IsisAdj, IsisCircuit, IsisRt, IsisVertex, VTYPE, isisName, isisRuntime, lspLife } from "./isis-daemon";
import { LEVELS, Level, isisCircuits, isisConfig, liveIsisConfig } from "./isis-config";
import { processes } from "./system-resources";
import * as w from "./isis-wire";

const LEVEL_TEXT: Record<number, string> = { 1: "L1", 2: "L2", 3: "L1L2" };

/** isis_misc.c time2string */
function timeText(s: number): string {
  let rest = Math.floor(s);
  if (rest <= 0) return "-";
  let out = "";
  for (const [unit, n] of [["Y", 31536000], ["M", 2628000], ["w", 604800], ["d", 86400], ["h", 3600], ["m", 60], ["s", 1]] as const) {
    if (rest >= n) out += `${Math.floor(rest / n)}${unit}`;
    rest %= n;
  }
  return out;
}

const hex4 = (n: number) => `0x${n.toString(16).padStart(4, "0")}`;
const hex8 = (n: number) => `0x${n.toString(16).padStart(8, "0")}`;

/** "Area TAG:" and the running daemon (undefined when the instance has no NET yet). */
function area(d: Device): { head: string; rt?: IsisRt } | undefined {
  const tag = isisConfig(d)?.instance?.tag;
  return tag === undefined ? undefined : { head: `Area ${tag}:`, rt: isisRuntime(d) };
}

/** id_to_sysid: a hostname or xxxx.xxxx.xxxx. */
function sysidOf(d: Device, rt: IsisRt | undefined, id: string): string | undefined {
  if (/^([0-9a-f]{4}\.){2}[0-9a-f]{4}$/i.test(id)) return id.replace(/\./g, "").toLowerCase();
  if (!rt) return undefined;
  if (isisName(d, rt, rt.sysid) === id) return rt.sysid;
  return Object.keys(rt.hosts).find((s) => rt.hosts[s] === id);
}

// --- show isis neighbor -----------------------------------------------------------

function adjDetail(d: Device, rt: IsisRt, c: IsisCircuit, a: IsisAdj, now: number): string[] {
  const left = Math.floor((a.lastMs + a.hold * 1000 - now) / 1000);
  const out = [
    ` ${isisName(d, rt, a.sysid).padEnd(20)}`,
    `    Interface: ${c.name}, Level: ${a.level}, State: ${a.state}${left < 0 ? " Expiring" : `, Expires in ${timeText(left)}`}`,
    `    Adjacency flaps: ${a.flaps}, Last: ${timeText((now - a.lastFlapMs) / 1000)} ago`,
    `    Circuit type: ${LEVEL_TEXT[a.circuitT]}, Speaks: IPv4`,
  ];
  const snpa = `    SNPA: ${w.idText(w.macHex(a.snpa))}`;
  if (c.type === "lan") {
    const known = a.lanId.slice(0, 12) === rt.sysid || rt.hosts[a.lanId.slice(0, 12)];
    out.push(`${snpa}, LAN id: ${known ? `${isisName(d, rt, a.lanId)}.${a.lanId.slice(12)}` : w.idText(a.lanId)}`);
    out.push(`    LAN Priority: ${a.priority}, ${a.dis ? "is DIS" : "is not DIS"}, DIS flaps: ${a.disFlaps}, Last: ${timeText((now - a.disMs) / 1000)} ago`);
  } else out.push(snpa);
  if (a.areas.length) out.push("    Area Address(es):", ...a.areas.map((x) => `      ${w.areaText(x)}`));
  if (a.ips.length) out.push("    IPv4 Address(es):", ...a.ips.map((x) => `      ${x}`));
  return [...out, ""];
}

export function renderIsisNeighbors(d: Device, now: number, detail: boolean, id?: string): string[] {
  const x = area(d);
  if (!x) return [];
  const sysid = id === undefined ? undefined : sysidOf(d, x.rt, id);
  if (id !== undefined && !sysid) return [`Invalid system id ${id}`];
  const out = [x.head];
  if (!detail) out.push(" System Id           Interface   L  State         Holdtime SNPA");
  for (const c of x.rt?.circuits ?? []) {
    for (const a of c.adjs) {
      if (sysid && a.sysid !== sysid) continue;
      if (detail) out.push(...adjDetail(d, x.rt!, c, a, now));
      else {
        const left = Math.floor((a.lastMs + a.hold * 1000 - now) / 1000);
        out.push(` ${isisName(d, x.rt!, a.sysid).padEnd(20)}${c.name.padEnd(12)}${String(a.level).padEnd(3)}${a.state.padEnd(13)}${left < 0 ? " Expiring " : ` ${String(left).padEnd(9)}`}${w.idText(w.macHex(a.snpa)).padEnd(10)}`);
      }
    }
  }
  return out;
}

// --- show isis interface ------------------------------------------------------------

const PADDING_TEXT = { adjacency: "during-adjacency-formation", none: "no" };

function circuitDetail(c: IsisCircuit): string[] {
  const out = [
    `  Interface: ${c.name}, State: Up, ${c.passive ? "Passive" : "Active"}, Circuit Id: 0x${c.id.toString(16)}`,
    `    Type: ${c.type}, Level: ${LEVEL_TEXT[c.level]}${c.type === "lan" ? `, SNPA: ${w.idText(w.macHex(c.mac))}` : ""}`,
  ];
  for (const l of LEVELS) {
    if (!(c.level & l)) continue;
    const i = l - 1;
    out.push(`    Level-${l} Information:`);
    if (c.passive) {
      out.push(`      Metric: ${c.metric[i]}`);
      continue;
    }
    out.push(`      Metric: ${c.metric[i]}, Active neighbors: ${c.adjs.filter((a) => a.state === "Up" && a.level & l).length}`);
    out.push(`      Hello interval: ${c.hello[i]}, Holddown count: ${c.mult[i]}, Padding: ${c.padding ? PADDING_TEXT[c.padding] : "yes"}`);
    out.push(`      CNSP interval: ${c.csnp[i]}, PSNP interval: ${c.psnp[i]}`);
    if (c.type === "lan") out.push(`      LAN Priority: ${c.priority[i]}, ${c.dr[i].isDis ? "is DIS" : "is not DIS"}`);
  }
  if (c.ips.length) out.push("    IP Prefix(es):", ...c.ips.map((a) => `      ${a.address}/${a.prefix}`));
  return [...out, ""];
}

export function renderIsisInterfaces(d: Device, detail: boolean, name?: string): string[] {
  const x = area(d);
  if (!x) return [];
  const out = [x.head];
  if (!detail) out.push("  Interface   CircId   State    Type     Level");
  const cfg = liveIsisConfig(d);
  for (const s of cfg ? isisCircuits(d, cfg) : []) {
    if (name !== undefined && s.iface.name !== name) continue;
    const c = x.rt?.circuits.find((k) => k.ifId === s.iface.id);
    if (detail) out.push(...(c ? circuitDetail(c) : [`  Interface: ${s.iface.name}, State: Config, ${s.passive ? "Passive" : "Active"}, Circuit Id: 0x0`, `    Type: ${s.type}, Level: ${LEVEL_TEXT[s.level]}`, ""]));
    else out.push(`  ${s.iface.name.padEnd(12)}0x${(c?.id ?? 0).toString(16).padEnd(7)}${(c ? "Up" : "Config").padEnd(9)}${s.type.padEnd(9)}${LEVEL_TEXT[s.level].padEnd(9)}`);
  }
  return out;
}

// --- show isis database ----------------------------------------------------------------

const lspName = (d: Device, rt: IsisRt, id: string) => `${isisName(d, rt, id).slice(0, 14)}.${id.slice(12, 14)}-${id.slice(14)}`;

/** isis_tlvs.c format_tlvs for the TLVs an LSP carries here. */
function lspTlvs(pdu: number[]): string[] {
  const t = w.parseTlvs(pdu, w.LSP_HDR);
  if (!t) return [];
  const proto = (n: number) => (n === w.NLPID_IP ? "IPv4" : n === 0x8e ? "IPv6" : "Unknown");
  return [
    ...(t.protocols ? [`Protocols Supported: ${t.protocols.map(proto).join(", ")}`] : []),
    ...(t.auth ? ["Authentication:", ...(t.auth.type === 1 ? [`  Password: ${String.fromCharCode(...t.auth.value)}`] : [`  HMAC-MD5: ${w.toHex(t.auth.value)}`])] : []),
    ...t.areas.map((a) => `Area Address: ${w.areaText(a)}`),
    ...t.isReach.map((r) => `IS Reachability: ${w.idText(r.id)} (Metric: ${r.metric})`),
    ...(t.hostname ? [`Hostname: ${t.hostname}`] : []),
    ...(t.teRouterId ? [`TE Router ID: ${t.teRouterId}`] : []),
    ...(t.routerCap ? [`Router Capability: ${t.routerCap.id} , D:${t.routerCap.flags & 2 ? 1 : 0}, S:${t.routerCap.flags & 1}`] : []),
    ...t.extIs.map((r) => `Extended Reachability: ${w.idText(r.id)} (Metric: ${r.metric})`),
    ...[...t.ipInt, ...t.ipExt].map((r) => `IP Reachability: ${r.dest}/${r.prefix} (Metric: ${r.metric})`),
    ...t.ips.map((a) => `IPv4 Interface Address: ${a}`),
    ...t.extIp.map((r) => `Extended IP Reachability: ${r.dest}/${r.prefix} (Metric: ${r.metric})${r.down ? " Down" : ""}`),
  ].map((l) => `  ${l}`);
}

/** lsp_for_sysid: "<hostname|sysid>[.<pseudo>[-<frag>]]" → LSP id. */
function lspIdOf(d: Device, rt: IsisRt, text: string): string | undefined {
  const m = text.match(/^(.*?)(?:\.([0-9a-f]{2}))?(?:-([0-9a-f]{2}))?$/i)!;
  const sys = sysidOf(d, rt, m[1]);
  return sys && `${sys}${(m[2] ?? "00").toLowerCase()}${(m[3] ?? "00").toLowerCase()}`;
}

export function renderIsisDatabase(d: Device, now: number, detail: boolean, which?: string): string[] {
  const x = area(d);
  if (!x) return [];
  const out = [x.head];
  const { rt } = x;
  if (!rt) return out;
  for (const level of LEVELS) {
    const db = rt.level[level - 1].lspdb;
    const ids = Object.keys(db).sort().filter((id) => which === undefined || id === lspIdOf(d, rt, which));
    if (!ids.length) continue;
    out.push(`IS-IS Level-${level} link-state database:`, "LSP ID                  PduLen  SeqNumber   Chksum  Holdtime  ATT/P/OL");
    for (const id of ids) {
      const l = db[id];
      const h = w.parseLsp(l.pdu);
      const life = lspLife(l, now);
      const ageOut = l.zeroMs === undefined ? 60 : Math.max(0, Math.ceil((l.zeroMs + l.zeroAge! * 1000 - now) / 1000));
      const hold = life === 0 ? `${`(${ageOut})`.padStart(7)}   ` : ` ${String(life).padStart(5)}    `;
      const bits = h.bits ? `${h.bits & 0x78 ? 1 : 0}/${h.bits & 0x80 ? 1 : 0}/${h.bits & w.LSP_OL ? 1 : 0}` : " none";
      out.push(`${lspName(d, rt, id).padEnd(21)}${l.own ? "*" : " "}  ${String(h.length).padStart(5)}   ${hex8(h.seq)}  ${hex4(h.checksum)}  ${hold}${bits}`);
      if (detail) out.push(...lspTlvs(l.pdu), "");
    }
    if (which === undefined) out.push(`    ${ids.length} LSPs`, "");
  }
  return out;
}

// --- show isis topology --------------------------------------------------------------------

const VTYPE_TEXT: Record<number, string> = { [VTYPE.PSEUDO_IS]: "pseudo_IS", [VTYPE.PSEUDO_TE_IS]: "pseudo_TE-IS", [VTYPE.IS]: "IS", [VTYPE.TE_IS]: "TE-IS", [VTYPE.IP_INTERNAL]: "IP internal", [VTYPE.IP_EXTERNAL]: "IP external", [VTYPE.IP_TE]: "IP TE" };

function pathTable(d: Device, rt: IsisRt, paths: IsisVertex[]): string[] {
  const name = (v: { id: string; type: number }) => (v.type <= VTYPE.TE_IS ? isisName(d, rt, v.id) : v.id);
  const rows: string[][] = [["Vertex", "Type", "Metric", "Next-Hop", "Interface", "Parent"]];
  for (const v of paths) {
    if (v.type <= VTYPE.TE_IS && v.id.startsWith(rt.sysid)) {
      rows.push([name(v), "", "", "", "", ""]);
      continue;
    }
    for (let i = 0; i < Math.max(v.adjs.length, v.parents.length); i++) {
      // With fewer next hops than parents (or the reverse) FRR repeats the last one.
      const a = v.adjs[Math.min(i, v.adjs.length - 1)];
      const p = v.parents[Math.min(i, v.parents.length - 1)];
      rows.push([...(i ? ["", "", ""] : [name(v), VTYPE_TEXT[v.type], String(v.dist)]), a ? isisName(d, rt, a.sysid) : "", a?.ifName ?? "", `${name(p)}(${p.type})`]);
    }
  }
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)) + 2);
  const lines = rows.map((r) => ` ${r.map((c, i) => c.padEnd(width[i])).join("")}`);
  return [lines[0], ` ${"-".repeat(width.reduce((a, b) => a + b, 0))}`, ...lines.slice(1), ""];
}

export function renderIsisTopology(d: Device, level?: Level): string[] {
  const x = area(d);
  if (!x) return [];
  const out = [x.head];
  for (const l of LEVELS) {
    const paths = x.rt?.level[l - 1].paths ?? [];
    if ((level && l !== level) || !paths.length) continue;
    out.push(`IS-IS paths to level-${l} routers that speak IP`, ...pathTable(d, x.rt!, paths), "");
  }
  return [...out, ""];
}

// --- show isis summary --------------------------------------------------------------------------

const COUNTER_NAME: [number, string][] = [[15, " L1 IIH"], [16, " L2 IIH"], [17, "P2P IIH"], [18, " L1 LSP"], [20, " L2 LSP"], [24, "L1 CSNP"], [25, "L2 CSNP"], [26, "L1 PSNP"], [27, "L2 PSNP"]];

export function renderIsisSummary(d: Device, now: number): string[] {
  const x = area(d);
  if (!x) return [];
  const { rt } = x;
  const counters = (c: Record<string, number> = {}) => COUNTER_NAME.filter(([t]) => c[t]).map(([t, n]) => `    ${n}: ${c[t]}`);
  const out = ["vrf             : default"];
  const pid = processes(d, now).find((p) => p.name === "isisd")?.pid;
  if (pid !== undefined) out.push(`Process Id      : ${pid}`);
  if (!rt) return [...out, "Number of areas : 1", x.head];
  out.push(
    `System Id       : ${w.idText(rt.sysid)}`,
    `Up time         : ${frrUptime(now - rt.startedMs)} ago`,
    "Number of areas : 1",
    x.head,
    ...isisConfig(d)!.instance!.nets.map((n) => `  Net: ${n}`),
    "  TX counters per PDU type:",
    ...counters(rt.tx),
    `   LSP RXMT: ${rt.rxmt}`,
    "  RX counters per PDU type:",
    ...counters(rt.rx),
    "  Drop counters per PDU type:",
    ...counters(rt.drop),
    "  Advertise high metrics: Disabled",
  );
  for (const l of LEVELS) {
    if (!(rt.isType & l)) continue;
    const lv = rt.level[l - 1];
    out.push(`  Level-${l}:`, `    LSP0 regenerated: ${lv.generated}`, `         LSPs purged: ${lv.purged}`, lv.spfDirty ? "    SPF: (pending)" : "    SPF:", "      minimum interval  : 1");
    if (rt.circuits.length) out.push("    IPv4 route computation:", `      last run elapsed  : ${lv.spfMs === undefined ? "never" : `${frrUptime(now - lv.spfMs)} ago`}`, `      last run duration : ${lv.spfUs} usec`, `      run count         : ${lv.spfRuns}`);
  }
  return out;
}
