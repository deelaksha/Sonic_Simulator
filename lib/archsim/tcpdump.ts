/**
 * Simulated tcpdump: option parsing, a practical subset of the BPF filter
 * language, and tcpdump-style output lines. It only formats Observations the
 * engine already recorded — starting a capture never generates traffic.
 */
import { PORT_NAMES } from "./catalog";
import type { FrameInfo, Observation } from "./types";

type Prim = { not: boolean; kind: "vlan" | "arp" | "lldp" | "icmp" | "icmp6" | "ip" | "ip6" | "tcp" | "udp" | "port" | "host" | "ether"; arg?: string };

export interface TcpdumpOpts {
  iface: string;
  nn: boolean;
  e: boolean;
  v: number;
  count?: number;
  filter: Prim[];
  expr: string;
}

const PORT_NAME: Record<number, string> = { 22: "ssh", 23: "telnet", 53: "domain", 80: "http", 179: "bgp", 443: "https", 4789: "4789", 6343: "sflow", 8888: "8888" };
const ETHERTYPE: Record<FrameInfo["ethertype"], string> = { IPv4: "IPv4 (0x0800)", IPv6: "IPv6 (0x86dd)", ARP: "ARP (0x0806)", LLDP: "LLDP (0x88cc)", Ethernet: "Unknown (0x88b5)" };
const PROTO_NUM: Record<string, number> = { icmp: 1, tcp: 6, udp: 17, ospf: 89, icmp6: 58 };

export function validIface(i: string): boolean {
  return i === "any" || i === "eth0" || PORT_NAMES.includes(i) || /^(Vlan|PortChannel)\d+$/.test(i);
}

export function parseTcpdump(line: string): TcpdumpOpts | { error: string } {
  const t = line.trim().split(/\s+/);
  if (t[0] !== "tcpdump") return { error: "not a tcpdump command" };
  const o: TcpdumpOpts = { iface: "", nn: false, e: false, v: 0, filter: [], expr: "" };
  let i = 1;
  for (; i < t.length && t[i].startsWith("-"); i++) {
    const f = t[i];
    if (f === "-i") o.iface = t[++i] ?? "";
    else if (f === "-c") {
      o.count = Number(t[++i]);
      if (!Number.isInteger(o.count) || o.count < 1) return { error: "tcpdump: invalid packet count" };
    } else if (/^-[nevl]+$/.test(f)) {
      if (f.includes("n")) o.nn = true;
      if (f.includes("e")) o.e = true;
      o.v = Math.max(o.v, (f.match(/v/g) ?? []).length);
    } else return { error: `tcpdump: invalid option -- '${f.slice(1)}'` };
  }
  if (!o.iface) return { error: "tcpdump: an interface is required here: use -i <EthernetN|VlanN|eth0|any>" };
  if (!validIface(o.iface)) return { error: `tcpdump: ${o.iface}: No such device exists` };
  const ex = t.slice(i).filter((x) => x !== "and" && x !== "&&");
  o.expr = t.slice(i).join(" ");
  for (let k = 0; k < ex.length; k++) {
    let not = false;
    if (ex[k] === "not" || ex[k] === "!") {
      not = true;
      k++;
    }
    const w = ex[k];
    if (["arp", "lldp", "icmp", "icmp6", "ip", "ip6", "tcp", "udp"].includes(w)) o.filter.push({ not, kind: w as Prim["kind"] });
    else if (w === "vlan") {
      const a = /^\d+$/.test(ex[k + 1] ?? "") ? ex[++k] : undefined;
      o.filter.push({ not, kind: "vlan", arg: a });
    } else if (w === "port" || w === "host") {
      if (!ex[k + 1]) return { error: "tcpdump: syntax error in filter expression" };
      o.filter.push({ not, kind: w, arg: ex[++k] });
    } else if (w === "ether" && ex[k + 1] === "host" && ex[k + 2]) {
      o.filter.push({ not, kind: "ether", arg: ex[k + 2].toLowerCase() });
      k += 2;
    } else if (w === "src" || w === "dst") {
      if (ex[k + 1] !== "host" || !ex[k + 2]) return { error: "tcpdump: syntax error in filter expression" };
      o.filter.push({ not, kind: "host", arg: ex[k + 2] });
      k += 2;
    } else return { error: `tcpdump: syntax error in filter expression near '${w}'` };
  }
  return o;
}

function primMatch(p: Prim, f: FrameInfo): boolean {
  switch (p.kind) {
    case "vlan":
      return f.vlan !== undefined && (!p.arg || f.vlan === Number(p.arg));
    case "arp":
      return f.ethertype === "ARP";
    case "lldp":
      return f.ethertype === "LLDP";
    case "ip":
      return f.ethertype === "IPv4";
    case "ip6":
      return f.ethertype === "IPv6";
    case "icmp":
      return f.proto === "icmp";
    case "icmp6":
      return f.proto === "icmp6";
    case "tcp":
    case "udp":
      return f.proto === p.kind;
    case "port":
      return f.l4Dst === Number(p.arg);
    case "host":
      return f.srcIp === p.arg || f.dstIp === p.arg || f.vxlan?.srcIp === p.arg || f.vxlan?.dstIp === p.arg;
    case "ether":
      return f.srcMac === p.arg || f.dstMac === p.arg;
  }
}

/** Does this observation belong in this capture? (`points` selects CPU vs hardware observation.) */
export function matchObs(o: Observation, opts: TcpdumpOpts, points: Observation["point"][]): boolean {
  if (!points.includes(o.point)) return false;
  if (opts.iface !== "any") {
    if (/^Vlan\d+$/.test(opts.iface)) {
      if (o.vid !== Number(opts.iface.slice(4))) return false;
    } else if (o.iface !== opts.iface) return false;
  }
  return opts.filter.every((p) => primMatch(p, o.frame) !== p.not);
}

const two = (n: number) => String(n).padStart(2, "0");
export function tsStr(ts: number): string {
  const d = new Date(ts);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}000`;
}

/** One tcpdump output line (plus a -v detail line) for an observation. */
export function formatObs(o: Observation, opts: Pick<TcpdumpOpts, "nn" | "e" | "v" | "iface">): string {
  const f = o.frame;
  const pn = (n?: number) => (n === undefined ? "" : `.${opts.nn ? n : (PORT_NAME[n] ?? n)}`);
  const head = opts.iface === "any" ? `${o.iface} ${o.dir === "rx" ? "In " : "Out"} ` : "";
  let l2 = "";
  if (opts.e) {
    l2 = f.vlan !== undefined ? `${f.srcMac} > ${f.dstMac}, ethertype 802.1Q (0x8100), length ${f.len + 4}: vlan ${f.vlan}, p 0, ethertype ${ETHERTYPE[f.ethertype]}, ` : `${f.srcMac} > ${f.dstMac}, ethertype ${ETHERTYPE[f.ethertype]}, length ${f.len}: `;
  }
  let body: string;
  if (f.ethertype === "IPv4" || f.ethertype === "IPv6") {
    const ip = f.ethertype === "IPv4" ? "IP" : "IP6";
    const l4 = f.proto === "tcp" || f.proto === "udp";
    const sp = l4 ? pn(49152) : "";
    const dp = l4 ? pn(f.l4Dst) : "";
    const verbose = opts.v ? `(tos 0x${((f.dscp ?? 0) << 2).toString(16)}, ttl ${f.ttl ?? 64}, id 0, offset 0, flags [DF], proto ${(f.proto ?? "ip").toUpperCase()} (${PROTO_NUM[f.proto ?? ""] ?? 0}), length ${f.len - 14})\n    ` : "";
    body = `${ip} ${verbose}${f.srcIp}${sp} > ${f.dstIp}${dp}: ${f.info}`;
    if (f.vxlan) body += `\n    ${f.vxlan.inner}: inner frame (VNI ${f.vxlan.vni})`;
  } else body = f.info;
  const agg = o.count > 1 ? `   [+${(o.count - 1).toLocaleString()} more identical packets — aggregated]` : "";
  return `${tsStr(o.ts)} ${head}${l2}${body}${agg}`;
}
