/**
 * Simulated KLISH (IS-CLI) front end. Config commands are parsed and type-checked
 * like KLISH, then turned into a transaction: the RESTCONF request the actioner
 * would send, the CONFIG_DB changes the transformer would produce, and any CVL
 * (semantic) error. `show` commands read the same DBs / hardware tables the real
 * ones do (e.g. `show mac address-table` reads ASIC_DB like fdbshow).
 */
import { PORT_NAMES } from "./catalog";
import { Change, aclTableOid } from "./pipeline";
import { SimState, bridgePortName, getRow, inPrefix, ip4, isV6, keysOf, networkOf, oidNum, parsePrefix, portOid } from "./state";
import { DB_NAMES, DbName, Row } from "./types";
import { formatObs, matchObs, parseTcpdump } from "./tcpdump";
import type { VendorProfile } from "./vendors";

export type Mode =
  | { kind: "exec" }
  | { kind: "config" }
  | { kind: "if"; name: string }
  | { kind: "acl"; name: string }
  | { kind: "bgp"; asn: string }
  | { kind: "ospf" }
  | { kind: "vxlan"; name: string }
  | { kind: "mclag"; domain: string };

export interface Txn {
  cmd: string;
  actioner: string;
  method: "PATCH" | "DELETE";
  path: string;
  body?: string;
  changes: Change[];
  /** CVL semantic failure (the request reaches CVL and is rejected there). */
  cvlError?: string;
}

export interface CliOut {
  output: string[];
  mode?: Mode;
  txn?: Txn;
  parseError?: boolean;
  /** clear the terminal screen */
  clear?: boolean;
  clearCounters?: boolean;
}

export const EXEC: Mode = { kind: "exec" };
const CONFIG: Mode = { kind: "config" };

export function prompt(m: Mode): string {
  switch (m.kind) {
    case "exec":
      return "sonic#";
    case "config":
      return "sonic(config)#";
    case "if":
      return `sonic(conf-if-${m.name})#`;
    case "acl":
      return `sonic(config-ipv4-acl)#`;
    case "bgp":
      return `sonic(config-router-bgp)#`;
    case "ospf":
      return `sonic(config-router-ospf)#`;
    case "vxlan":
      return `sonic(config-if-vtep-${m.name})#`;
    case "mclag":
      return `sonic(config-mclag-domain-${m.domain})#`;
  }
}

function perr(line: string, tokens: string[], at: number): CliOut {
  const off = tokens.slice(0, at).reduce((a, x) => a + x.length + 1, 0);
  return { output: [`  ${line.trim()}`, `  ${" ".repeat(off)}^`, `% Error: Invalid input detected at "^" marker.`], parseError: true };
}

const is = (tok: string | undefined, word: string, min = 2) => !!tok && tok.length >= Math.min(min, word.length) && word.startsWith(tok.toLowerCase());
const cfg = (st: SimState, k: string) => getRow(st, "CONFIG_DB", k);
const cfgKeys = (st: SimState, p: string) => keysOf(st, "CONFIG_DB", p);

/** "Ethernet8" | "Ethernet 8" | "Eth8" | "PortChannel10" | "Vlan100" … → [name, tokensUsed] */
function parseIf(t: string[], i: number): [string, number] | null {
  const a = t[i];
  if (!a) return null;
  const m = /^(ethernet|eth|portchannel|po|vlan)\s*(\d+)?$/i.exec(a);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  let n = m[2];
  let used = 1;
  if (n === undefined) {
    if (!/^\d+$/.test(t[i + 1] ?? "")) return null;
    n = t[i + 1];
    used = 2;
  }
  const base = kind.startsWith("e") ? "Ethernet" : kind.startsWith("p") ? "PortChannel" : "Vlan";
  return [`${base}${Number(n)}`, used];
}

function vlanList(s: string | undefined): number[] | null {
  if (!s) return null;
  const out: number[] = [];
  for (const part of s.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 1 || b > 4094 || a > b) return null;
    for (let x = a; x <= b; x++) out.push(x);
  }
  return out;
}

const json = (o: unknown) => JSON.stringify(o);
const OCI = "/restconf/data/openconfig-interfaces:interfaces";

function txn(cmd: string, actioner: string, method: Txn["method"], path: string, body: unknown, changes: Change[], cvlError?: string): CliOut {
  return { output: [], txn: { cmd, actioner, method, path, body: body === undefined ? undefined : json(body), changes, cvlError } };
}

const memberships = (st: SimState, port: string) =>
  cfgKeys(st, "VLAN_MEMBER|")
    .filter((k) => k.endsWith(`|${port}`))
    .map((k) => ({ vlan: k.split("|")[1], mode: cfg(st, k)!.tagging_mode }));
const lagOf = (st: SimState, port: string) => cfgKeys(st, "PORTCHANNEL_MEMBER|").find((k) => k.endsWith(`|${port}`))?.split("|")[1];
const intfTable = (n: string) => (n.startsWith("Vlan") ? "VLAN_INTERFACE" : n.startsWith("PortChannel") ? "PORTCHANNEL_INTERFACE" : "INTERFACE");
const addrsOf = (st: SimState, n: string) => cfgKeys(st, `${intfTable(n)}|${n}|`).map((k) => k.split("|")[2]);
const allAddrs = (st: SimState) =>
  ["INTERFACE", "VLAN_INTERFACE", "PORTCHANNEL_INTERFACE"].flatMap((t) => cfgKeys(st, `${t}|`).filter((k) => k.split("|").length === 3).map((k) => ({ ifn: k.split("|")[1], addr: k.split("|")[2] })));

/* ================================================================ dispatch */

export function interpret(st: SimState, v: VendorProfile, mode: Mode, raw: string): CliOut {
  const line = raw.trim();
  if (!line || line.startsWith("!")) return { output: [] };
  const t = line.split(/\s+/);
  const w0 = t[0].toLowerCase();
  if (w0 === "end") return { output: [], mode: EXEC };
  if (w0 === "exit") return { output: [], mode: mode.kind === "exec" ? EXEC : mode.kind === "config" ? EXEC : CONFIG };
  if (w0 === "clear" && t.length === 1) return { output: [], clear: true };
  if (w0 === "?" || w0 === "help") return { output: help(mode) };
  if (w0 === "do" && mode.kind !== "exec") {
    const r = execCmd(st, v, t.slice(1).join(" "), t.slice(1));
    return { ...r, mode: r.mode && r.mode.kind !== "exec" ? r.mode : undefined };
  }
  if (mode.kind === "exec") return execCmd(st, v, line, t);
  const sub = mode.kind === "config" ? null : subCmd(st, mode, line, t);
  if (sub) return sub;
  const c = configCmd(st, line, t);
  if (c) return c;
  return perr(line, t, 0);
}

function help(mode: Mode): string[] {
  const common = ["exit / end / do <exec-command>"];
  switch (mode.kind) {
    case "exec":
      return [
        "configure terminal",
        "show vlan brief | mac address-table | ip route | ip arp | ipv6 neighbors | interface status | interface counters",
        "show running-configuration | lldp table | sflow | ip access-lists | queue counters [EthernetN|CPU]",
        "show ip bgp summary | ip ospf neighbor | mclag brief | vxlan tunnel | portchannel summary | platform temperature | version",
        "sonic-db-cli <DB> keys <pattern> | hgetall <key>     (CONFIG_DB APPL_DB STATE_DB ASIC_DB COUNTERS_DB)",
        'tcpdump -i <EthernetN>     bcmcmd "vlan show|l2 show|l3 defip show|l3 l3table show|fp show"     asic-dump <vlan|fdb|route|neigh|acl|port|trap>',
        "dump state <name>     clear counters     write memory     clear (screen)",
      ];
    case "config":
      return [
        "vlan <1-4094>  |  no vlan <id>  |  interface Vlan <id>",
        "interface Ethernet<N> | PortChannel<N> | vxlan <name>",
        "ip route <prefix> <nexthop>  |  no ip route <prefix>",
        "ip access-list <name>  |  sflow enable  |  sflow collector <ip> [port]",
        "router bgp <asn>  |  router ospf  |  mclag domain <id>",
        "mirror-session <name> destination Ethernet<N> source Ethernet<N> [direction rx|tx|both]   (SPAN)",
        ...common,
      ];
    case "if":
      return mode.name.startsWith("Vlan")
        ? ["ip address A.B.C.D/M  |  ipv6 address X::Y/M  |  no ip address", ...common]
        : [
            "switchport access Vlan <id>  |  no switchport access Vlan",
            "switchport trunk allowed Vlan [add|remove] <list>  |  no switchport trunk allowed Vlan",
            "shutdown | no shutdown | speed <10000|25000|40000|50000|100000> | description <text>",
            "ip address A.B.C.D/M | ipv6 address X::Y/M | no ip address",
            "channel-group <n> | no channel-group | mclag <domain> (PortChannel)",
            "ip access-group <name> in | sflow sampling-rate <256-8388608>",
            ...common,
          ];
    case "acl":
      return ["seq <n> permit|deny ip|tcp|udp|icmp <any|host A|A/M> <any|host B|B/M> [eq <port>]", "no seq <n>", ...common];
    case "bgp":
      return ["router-id A.B.C.D", "neighbor A.B.C.D remote-as <asn>", "no neighbor A.B.C.D", ...common];
    case "ospf":
      return ["router-id A.B.C.D", "network A.B.C.D/M area <id>", ...common];
    case "vxlan":
      return ["source-ip A.B.C.D", "map vni <vni> vlan <vid>", "no map vni <vni> vlan <vid>", ...common];
    case "mclag":
      return ["source-ip A.B.C.D", "peer-ip A.B.C.D", "peer-link Ethernet<N>|PortChannel<N>", ...common];
  }
}

/* ============================================================ config mode */

function configCmd(st: SimState, line: string, t: string[]): CliOut | null {
  const no = is(t[0], "no", 2);
  const a = no ? t.slice(1) : t;
  const off = no ? 1 : 0;
  const k0 = a[0]?.toLowerCase();

  // vlan <id>
  if (k0 === "vlan") {
    if (!/^\d+$/.test(a[1] ?? "") || Number(a[1]) < 1 || Number(a[1]) > 4094 || a.length > 2) return perr(line, t, off + 1);
    return vlanCreateDelete(st, line, Number(a[1]), no);
  }
  if (is(k0, "interface", 3)) {
    if (a[1]?.toLowerCase() === "vxlan") {
      if (!a[2]) return perr(line, t, off + 2);
      if (no) {
        const maps = cfgKeys(st, `VXLAN_TUNNEL_MAP|${a[2]}|`);
        return txn(line, "sonic_vxlan_actioner", "DELETE", `/restconf/data/sonic-vxlan:sonic-vxlan/VXLAN_TUNNEL/VXLAN_TUNNEL_LIST=${a[2]}`, undefined, [
          ...maps.map((k) => ({ op: "del" as const, table: "VXLAN_TUNNEL_MAP", key: k.slice("VXLAN_TUNNEL_MAP|".length) })),
          { op: "del", table: "VXLAN_TUNNEL", key: a[2] },
        ]);
      }
      return { output: [], mode: { kind: "vxlan", name: a[2] } };
    }
    const p = parseIf(a, 1);
    if (!p || a.length > 1 + p[1]) return perr(line, t, off + 1);
    const [name] = p;
    if (name.startsWith("Vlan")) {
      const vid = Number(name.slice(4));
      if (vid < 1 || vid > 4094) return perr(line, t, off + 1);
      return vlanCreateDelete(st, line, vid, no, true);
    }
    if (name.startsWith("Ethernet")) {
      if (!PORT_NAMES.includes(name)) return { output: [`%Error: Interface ${name} does not exist (valid: Ethernet0..Ethernet124, step 4)`] };
      if (no) return perr(line, t, 0);
      return { output: [], mode: { kind: "if", name } };
    }
    // PortChannel
    const n = Number(name.slice(11));
    if (n < 1 || n > 256) return perr(line, t, off + 1);
    const exists = !!cfg(st, `PORTCHANNEL|${name}`);
    if (no) {
      if (!exists) return { output: [`%Error: ${name} does not exist`] };
      const mem = cfgKeys(st, `PORTCHANNEL_MEMBER|${name}|`);
      return txn(line, "sonic_portchannel_actioner", "DELETE", `${OCI}/interface=${name}`, undefined, [{ op: "del", table: "PORTCHANNEL", key: name }], mem.length ? `%Error: ${name} has member ports (${mem.map((k) => k.split("|")[2]).join(", ")}) — remove them first` : undefined);
    }
    if (exists) return { output: [], mode: { kind: "if", name } };
    const r = txn(line, "sonic_portchannel_actioner", "PATCH", OCI, { interface: [{ name, config: { name } }] }, [{ op: "set", table: "PORTCHANNEL", key: name, fields: { admin_status: "up", mtu: "9100", min_links: "1", lacp_key: "auto" } }]);
    return { ...r, mode: { kind: "if", name } };
  }
  // ip route / ip access-list
  if (k0 === "ip" && is(a[1], "route", 2)) {
    const pfx = parsePrefix(a[2] ?? "");
    if (!pfx) return perr(line, t, off + 2);
    const prefix = networkOf(a[2]);
    const path = "/restconf/data/openconfig-network-instance:network-instances/network-instance=default/protocols/protocol=STATIC,static/static-routes";
    if (no) {
      if (!cfg(st, `STATIC_ROUTE|default|${prefix}`)) return { output: [`%Error: Route ${prefix} not found`] };
      return txn(line, "sonic_static_route_actioner", "DELETE", `${path}/static=${encodeURIComponent(prefix)}`, undefined, [{ op: "del", table: "STATIC_ROUTE", key: `default|${prefix}` }]);
    }
    const nh = a[3];
    if (!nh || (isV6(nh) ? !parsePrefix(`${nh}/128`) : ip4(nh) === null)) return perr(line, t, off + 3);
    return txn(line, "sonic_static_route_actioner", "PATCH", path, { static: [{ prefix, "next-hops": { "next-hop": [{ index: nh, config: { "next-hop": nh } }] } }] }, [{ op: "set", table: "STATIC_ROUTE", key: `default|${prefix}`, fields: { nexthop: nh } }]);
  }
  if (k0 === "ip" && is(a[1], "access-list", 3)) {
    const name = a[2];
    if (!name || !/^[\w-]+$/.test(name)) return perr(line, t, off + 2);
    const path = "/restconf/data/openconfig-acl:acl/acl-sets";
    if (no) {
      if (!cfg(st, `ACL_TABLE|${name}`)) return { output: [`%Error: ACL ${name} does not exist`] };
      const bound = cfg(st, `ACL_TABLE|${name}`)!.ports;
      return txn(line, "sonic_acl_actioner", "DELETE", `${path}/acl-set=${name},ACL_IPV4`, undefined, [...cfgKeys(st, `ACL_RULE|${name}|`).map((k) => ({ op: "del" as const, table: "ACL_RULE", key: k.slice(9) })), { op: "del", table: "ACL_TABLE", key: name }], bound ? `%Error: ACL ${name} is applied to ${bound} — remove the access-group first` : undefined);
    }
    if (cfg(st, `ACL_TABLE|${name}`)) return { output: [], mode: { kind: "acl", name } };
    const r = txn(line, "sonic_acl_actioner", "PATCH", path, { "acl-set": [{ name, type: "ACL_IPV4", config: { name, type: "ACL_IPV4" } }] }, [
      { op: "set", table: "ACL_TABLE", key: name, fields: { type: "L3", stage: "ingress", policy_desc: name, ports: "" } },
      { op: "set", table: "ACL_RULE", key: `${name}|DEFAULT_RULE`, fields: { PRIORITY: "1", PACKET_ACTION: "DROP", IP_TYPE: "IPV4ANY" } },
    ]);
    return { ...r, mode: { kind: "acl", name } };
  }
  if (k0 === "sflow") {
    const path = "/restconf/data/sonic-sflow:sonic-sflow";
    if (is(a[1], "enable", 2) && a.length === 2)
      return txn(line, "sonic_sflow_actioner", "PATCH", `${path}/SFLOW/SFLOW_LIST=global`, { admin_state: no ? "down" : "up" }, [{ op: "set", table: "SFLOW", key: "global", fields: { admin_state: no ? "down" : "up", polling_interval: "20" } }]);
    if (is(a[1], "collector", 3)) {
      const ip = a[2];
      if (!ip || ip4(ip) === null) return perr(line, t, off + 2);
      const port = a[3] ?? "6343";
      if (!/^\d+$/.test(port) || Number(port) > 65535) return perr(line, t, off + 3);
      if (no) {
        if (!cfg(st, `SFLOW_COLLECTOR|${ip}`)) return { output: [`%Error: collector ${ip} not configured`] };
        return txn(line, "sonic_sflow_actioner", "DELETE", `${path}/SFLOW_COLLECTOR/SFLOW_COLLECTOR_LIST=${ip}`, undefined, [{ op: "del", table: "SFLOW_COLLECTOR", key: ip }]);
      }
      const n = cfgKeys(st, "SFLOW_COLLECTOR|").length;
      return txn(line, "sonic_sflow_actioner", "PATCH", `${path}/SFLOW_COLLECTOR`, { name: ip, collector_ip: ip, collector_port: Number(port) }, [{ op: "set", table: "SFLOW_COLLECTOR", key: ip, fields: { collector_ip: ip, collector_port: port } }], n >= 2 && !cfg(st, `SFLOW_COLLECTOR|${ip}`) ? "%Error: At most 2 sFlow collectors are supported" : undefined);
    }
    return perr(line, t, off + 1);
  }
  if (k0 === "router" && is(a[1], "bgp", 2)) {
    if (no) {
      if (!cfg(st, "BGP_GLOBALS|default")) return { output: ["%Error: BGP is not configured"] };
      return txn(line, "sonic_bgp_actioner", "DELETE", "/restconf/data/openconfig-network-instance:network-instances/network-instance=default/protocols/protocol=BGP,bgp", undefined, [
        ...cfgKeys(st, "BGP_NEIGHBOR|default|").map((k) => ({ op: "del" as const, table: "BGP_NEIGHBOR", key: k.slice(13) })),
        { op: "del", table: "BGP_GLOBALS", key: "default" },
      ]);
    }
    const asn = a[2];
    if (!/^\d+$/.test(asn ?? "") || Number(asn) < 1 || Number(asn) > 4294967295) return perr(line, t, off + 2);
    const cur = cfg(st, "BGP_GLOBALS|default");
    if (cur && cur.local_asn !== asn) return { output: [`%Error: BGP is already running with AS ${cur.local_asn}`] };
    if (cur) return { output: [], mode: { kind: "bgp", asn } };
    const r = txn(line, "sonic_bgp_actioner", "PATCH", "/restconf/data/openconfig-network-instance:network-instances/network-instance=default/protocols/protocol=BGP,bgp/bgp/global/config", { as: Number(asn) }, [{ op: "set", table: "BGP_GLOBALS", key: "default", fields: { local_asn: asn } }]);
    return { ...r, mode: { kind: "bgp", asn } };
  }
  if (k0 === "router" && is(a[1], "ospf", 2)) {
    if (no) return txn(line, "sonic_ospf_actioner", "DELETE", "/restconf/data/sonic-ospfv2:sonic-ospfv2/OSPFV2_ROUTER", undefined, [...cfgKeys(st, "OSPFV2_ROUTER_AREA_NETWORK|").map((k) => ({ op: "del" as const, table: "OSPFV2_ROUTER_AREA_NETWORK", key: k.slice(27) })), { op: "del", table: "OSPFV2_ROUTER", key: "default" }]);
    if (cfg(st, "OSPFV2_ROUTER|default")) return { output: [], mode: { kind: "ospf" } };
    const r = txn(line, "sonic_ospf_actioner", "PATCH", "/restconf/data/openconfig-network-instance:network-instances/network-instance=default/protocols/protocol=OSPF,ospfv2", {}, [{ op: "set", table: "OSPFV2_ROUTER", key: "default", fields: { enable: "true" } }]);
    return { ...r, mode: { kind: "ospf" } };
  }
  if (k0 === "mirror-session") {
    const name = a[1];
    if (!name || !/^[\w-]+$/.test(name)) return perr(line, t, off + 1);
    const path = `/restconf/data/sonic-mirror-session:sonic-mirror-session/MIRROR_SESSION/MIRROR_SESSION_LIST=${name}`;
    if (no) {
      if (!cfg(st, `MIRROR_SESSION|${name}`)) return { output: [`%Error: mirror-session ${name} does not exist`] };
      return txn(line, "sonic_mirror_actioner", "DELETE", path, undefined, [{ op: "del", table: "MIRROR_SESSION", key: name }]);
    }
    // mirror-session NAME destination IF source IF [direction rx|tx|both]
    let i = 2;
    if (!is(a[i], "destination", 3)) return perr(line, t, off + i);
    const d = parseIf(a, i + 1);
    if (!d || !d[0].startsWith("Ethernet")) return perr(line, t, off + i + 1);
    i += 1 + d[1];
    if (!is(a[i], "source", 3)) return perr(line, t, off + i);
    const sIf = parseIf(a, i + 1);
    if (!sIf || !sIf[0].startsWith("Ethernet")) return perr(line, t, off + i + 1);
    i += 1 + sIf[1];
    let dir = "both";
    if (a[i]) {
      if (!is(a[i], "direction", 3) || !["rx", "tx", "both"].includes(a[i + 1]?.toLowerCase() ?? "")) return perr(line, t, off + i);
      dir = a[i + 1].toLowerCase();
    }
    const [dst, src] = [d[0], sIf[0]];
    const cvl = !PORT_NAMES.includes(dst) || !PORT_NAMES.includes(src)
      ? "%Error: Invalid interface"
      : dst === src
        ? "%Error: source and destination ports must differ"
        : memberships(st, dst).length || lagOf(st, dst) || addrsOf(st, dst).length
          ? `%Error: ${dst} cannot be a SPAN destination — it has VLAN / PortChannel / IP configuration`
          : cfgKeys(st, "MIRROR_SESSION|").some((k) => k !== `MIRROR_SESSION|${name}` && cfg(st, k)!.dst_port === dst)
            ? `%Error: ${dst} is already a mirror destination`
            : undefined;
    return txn(line, "sonic_mirror_actioner", "PATCH", path, { type: "SPAN", dst_port: dst, src_port: src, direction: dir.toUpperCase() }, [{ op: "set", table: "MIRROR_SESSION", key: name, fields: { type: "SPAN", dst_port: dst, src_port: src, direction: dir.toUpperCase() } }], cvl);
  }
  if (k0 === "mclag" && is(a[1], "domain", 2)) {
    const d = a[2];
    if (!/^\d+$/.test(d ?? "") || Number(d) < 1 || Number(d) > 4095) return perr(line, t, off + 2);
    if (no) {
      const mem = cfgKeys(st, `MCLAG_INTERFACE|${d}|`);
      return txn(line, "sonic_mclag_actioner", "DELETE", `/restconf/data/sonic-mclag:sonic-mclag/MCLAG_DOMAIN/MCLAG_DOMAIN_LIST=${d}`, undefined, [{ op: "del", table: "MCLAG_DOMAIN", key: d }], mem.length ? "%Error: Remove MCLAG member interfaces first" : undefined);
    }
    return { output: [], mode: { kind: "mclag", domain: d } };
  }
  return null;
}

function vlanCreateDelete(st: SimState, line: string, vid: number, no: boolean, enter = true): CliOut {
  const name = `Vlan${vid}`;
  const exists = !!cfg(st, `VLAN|${name}`);
  if (no) {
    if (!exists) return { output: [`%Error: ${name} does not exist`] };
    const members = cfgKeys(st, `VLAN_MEMBER|${name}|`).map((k) => k.split("|")[2]);
    const ips = cfgKeys(st, `VLAN_INTERFACE|${name}`);
    const vni = cfgKeys(st, "VXLAN_TUNNEL_MAP|").find((k) => k.endsWith(`_${name}`));
    const cvl = members.length
      ? `%Error: ${name} has member ports (${members.join(", ")}) — CVL: VLAN_MEMBER entries still reference VLAN|${name}`
      : ips.length
        ? `%Error: ${name} has L3 configuration — remove 'ip address' first`
        : vni
          ? `%Error: ${name} is mapped to a VXLAN VNI`
          : undefined;
    return txn(line, "sonic_vlan_actioner", "DELETE", `${OCI}/interface=${name}`, undefined, [{ op: "del", table: "VLAN", key: name }], cvl);
  }
  const mode: Mode = { kind: "if", name };
  if (exists) return { output: [], mode: enter ? mode : undefined };
  const r = txn(line, "sonic_vlan_actioner", "PATCH", OCI, { interface: [{ name, config: { name, mtu: 9100 } }] }, [{ op: "set", table: "VLAN", key: name, fields: { vlanid: String(vid) } }]);
  return { ...r, mode: enter ? mode : undefined };
}

/* ========================================================== sub-modes */

function subCmd(st: SimState, mode: Mode, line: string, t: string[]): CliOut | null {
  const no = is(t[0], "no", 2);
  const a = no ? t.slice(1) : t;
  const off = no ? 1 : 0;
  const k0 = a[0]?.toLowerCase();

  if (mode.kind === "if") {
    const ifn = mode.name;
    const ifPath = `${OCI}/interface=${ifn}`;
    const svlan = `${ifPath}/openconfig-if-ethernet:ethernet/openconfig-vlan:switched-vlan/config`;
    const isPort = ifn.startsWith("Ethernet");
    const isVlan = ifn.startsWith("Vlan");

    if ((k0 === "ip" || k0 === "ipv6") && is(a[1], "address", 2)) {
      const v6 = k0 === "ipv6";
      const tbl = intfTable(ifn);
      if (no) {
        const addrs = addrsOf(st, ifn).filter((x) => isV6(x) === v6 && (!a[2] || x === a[2]));
        if (!addrs.length) return { output: [`%Error: No ${v6 ? "IPv6" : "IPv4"} address configured on ${ifn}`] };
        const remaining = addrsOf(st, ifn).filter((x) => !addrs.includes(x));
        return txn(line, "sonic_intf_actioner", "DELETE", `${ifPath}/subinterfaces/subinterface=0/openconfig-if-ip:${v6 ? "ipv6" : "ipv4"}/addresses`, undefined, [
          ...addrs.map((x) => ({ op: "del" as const, table: tbl, key: `${ifn}|${x}` })),
          ...(remaining.length ? [] : [{ op: "del" as const, table: tbl, key: ifn }]),
        ]);
      }
      const pfx = parsePrefix(a[2] ?? "");
      if (!pfx || pfx.v6 !== v6 || pfx.len === 0 || (!v6 && pfx.len > 31 && pfx.len !== 32)) return perr(line, t, off + 2);
      if (!isVlan && memberships(st, ifn).length) return txn(line, "sonic_intf_actioner", "PATCH", ifPath, {}, [], `%Error: ${ifn} is a switchport (member of ${memberships(st, ifn).map((m) => m.vlan).join(", ")}) — remove VLAN membership before configuring L3`);
      if (isPort && lagOf(st, ifn)) return txn(line, "sonic_intf_actioner", "PATCH", ifPath, {}, [], `%Error: ${ifn} is a member of ${lagOf(st, ifn)} — configure the address on the PortChannel`);
      const clash = allAddrs(st).find((x) => x.ifn !== ifn && isV6(x.addr) === v6 && (inPrefix(pfx.ip, networkOf(x.addr)) || inPrefix(x.addr.split("/")[0], networkOf(a[2]))));
      const ch: Change[] = [];
      if (!cfg(st, `${tbl}|${ifn}`)) ch.push({ op: "set", table: tbl, key: ifn, fields: {} });
      ch.push({ op: "set", table: tbl, key: `${ifn}|${a[2]}`, fields: {} });
      return txn(
        line,
        "sonic_intf_actioner",
        "PATCH",
        `${ifPath}/subinterfaces/subinterface=0/openconfig-if-ip:${v6 ? "ipv6" : "ipv4"}/addresses`,
        { address: [{ ip: pfx.ip, config: { ip: pfx.ip, "prefix-length": pfx.len } }] },
        ch,
        isVlan && !cfg(st, `VLAN|${ifn}`) ? `%Error: ${ifn} does not exist` : clash ? `%Error: ${a[2]} overlaps with ${clash.addr} on ${clash.ifn}` : undefined,
      );
    }
    if (isVlan) return null;

    if (is(k0, "switchport", 3)) {
      if (is(a[1], "access", 2)) {
        if (!(a[2]?.toLowerCase() === "vlan")) return perr(line, t, off + 2);
        const cur = memberships(st, ifn).find((m) => m.mode === "untagged");
        if (no) {
          if (!cur) return { output: [`%Error: ${ifn} has no access VLAN`] };
          return txn(line, "sonic_vlan_actioner", "DELETE", `${svlan}/access-vlan`, undefined, [{ op: "del", table: "VLAN_MEMBER", key: `${cur.vlan}|${ifn}` }]);
        }
        const vid = Number(a[3]);
        if (!/^\d+$/.test(a[3] ?? "") || vid < 1 || vid > 4094) return perr(line, t, off + 3);
        const vlan = `Vlan${vid}`;
        if (cur?.vlan === vlan) return { output: [] };
        const tagged = memberships(st, ifn).find((m) => m.vlan === vlan && m.mode === "tagged");
        const ch: Change[] = [];
        if (cur) ch.push({ op: "del", table: "VLAN_MEMBER", key: `${cur.vlan}|${ifn}` });
        if (tagged) ch.push({ op: "del", table: "VLAN_MEMBER", key: `${vlan}|${ifn}` });
        ch.push({ op: "set", table: "VLAN_MEMBER", key: `${vlan}|${ifn}`, fields: { tagging_mode: "untagged" } });
        return txn(line, "sonic_vlan_actioner", "PATCH", svlan, { "openconfig-vlan:config": { "interface-mode": "ACCESS", "access-vlan": vid } }, ch, l2Check(st, ifn, [vid]));
      }
      if (is(a[1], "trunk", 2)) {
        if (!is(a[2], "allowed", 2) || a[3]?.toLowerCase() !== "vlan") return perr(line, t, off + 2);
        let i = 4;
        let op: "set" | "add" | "remove" = "set";
        if (is(a[4], "add", 2)) [op, i] = ["add", 5];
        else if (is(a[4], "remove", 2)) [op, i] = ["remove", 5];
        const curT = memberships(st, ifn).filter((m) => m.mode === "tagged").map((m) => Number(m.vlan.slice(4)));
        if (no) {
          const list = a[i] ? vlanList(a[i]) : curT;
          if (!list) return perr(line, t, off + i);
          const rm = list.filter((x) => curT.includes(x));
          if (!rm.length) return { output: [`%Error: ${ifn} is not a trunk member of those VLANs`] };
          return txn(line, "sonic_vlan_actioner", "DELETE", `${svlan}/trunk-vlans`, undefined, rm.map((x) => ({ op: "del" as const, table: "VLAN_MEMBER", key: `Vlan${x}|${ifn}` })));
        }
        const list = vlanList(a[i]);
        if (!list || a.length > i + 1) return perr(line, t, off + i);
        if (op === "remove") {
          const rm = list.filter((x) => curT.includes(x));
          return txn(line, "sonic_vlan_actioner", "DELETE", `${svlan}/trunk-vlans`, undefined, rm.map((x) => ({ op: "del" as const, table: "VLAN_MEMBER", key: `Vlan${x}|${ifn}` })));
        }
        const access = memberships(st, ifn).find((m) => m.mode === "untagged");
        const clash = access && list.includes(Number(access.vlan.slice(4))) ? `%Error: ${access.vlan} is the access VLAN of ${ifn}` : undefined;
        const add = list.filter((x) => !curT.includes(x));
        return txn(line, "sonic_vlan_actioner", "PATCH", svlan, { "openconfig-vlan:config": { "interface-mode": "TRUNK", "trunk-vlans": list } }, add.map((x) => ({ op: "set" as const, table: "VLAN_MEMBER", key: `Vlan${x}|${ifn}`, fields: { tagging_mode: "tagged" } })), clash ?? l2Check(st, ifn, list));
      }
      return perr(line, t, off + 1);
    }
    if (is(k0, "shutdown", 3) && a.length === 1) {
      if (!isPort) return { output: ["%Error: shutdown on PortChannels is not modelled — shut the member ports"] };
      return txn(line, "sonic_intf_actioner", "PATCH", `${ifPath}/config/enabled`, { "openconfig-interfaces:enabled": no }, [{ op: "set", table: "PORT", key: ifn, fields: { admin_status: no ? "up" : "down" } }]);
    }
    if (is(k0, "speed", 2) && !no && isPort) {
      if (!["10000", "25000", "40000", "50000", "100000"].includes(a[1] ?? "")) return perr(line, t, off + 1);
      return txn(line, "sonic_intf_actioner", "PATCH", `${ifPath}/openconfig-if-ethernet:ethernet/config/port-speed`, { "openconfig-if-ethernet:port-speed": `SPEED_${Number(a[1]) / 1000}GB` }, [{ op: "set", table: "PORT", key: ifn, fields: { speed: a[1] } }]);
    }
    if (is(k0, "description", 3) && isPort) {
      return txn(line, "sonic_intf_actioner", "PATCH", `${ifPath}/config/description`, { description: no ? "" : a.slice(1).join(" ") }, [{ op: "set", table: "PORT", key: ifn, fields: { description: no ? "" : a.slice(1).join(" ") } }]);
    }
    if (is(k0, "channel-group", 3) && isPort) {
      const cur = lagOf(st, ifn);
      if (no) {
        if (!cur) return { output: [`%Error: ${ifn} is not a PortChannel member`] };
        return txn(line, "sonic_portchannel_actioner", "DELETE", `${ifPath}/openconfig-if-ethernet:ethernet/config/openconfig-if-aggregate:aggregate-id`, undefined, [{ op: "del", table: "PORTCHANNEL_MEMBER", key: `${cur}|${ifn}` }]);
      }
      if (!/^\d+$/.test(a[1] ?? "")) return perr(line, t, off + 1);
      const lag = `PortChannel${Number(a[1])}`;
      const cvl = !cfg(st, `PORTCHANNEL|${lag}`)
        ? `%Error: ${lag} does not exist — create it with 'interface PortChannel ${a[1]}'`
        : cur
          ? `%Error: ${ifn} is already a member of ${cur}`
          : memberships(st, ifn).length
            ? `%Error: ${ifn} has VLAN configuration — remove it before adding to a PortChannel`
            : addrsOf(st, ifn).length
              ? `%Error: ${ifn} has an IP address`
              : undefined;
      return txn(line, "sonic_portchannel_actioner", "PATCH", `${ifPath}/openconfig-if-ethernet:ethernet/config/openconfig-if-aggregate:aggregate-id`, { "openconfig-if-aggregate:aggregate-id": lag }, [{ op: "set", table: "PORTCHANNEL_MEMBER", key: `${lag}|${ifn}`, fields: {} }], cvl);
    }
    if (is(k0, "mclag", 3) && ifn.startsWith("PortChannel")) {
      const d = a[1];
      const cur = cfgKeys(st, "MCLAG_INTERFACE|").find((k) => k.endsWith(`|${ifn}`));
      if (no) {
        if (!cur) return { output: [`%Error: ${ifn} is not an MCLAG interface`] };
        return txn(line, "sonic_mclag_actioner", "DELETE", "/restconf/data/sonic-mclag:sonic-mclag/MCLAG_INTERFACE", undefined, [{ op: "del", table: "MCLAG_INTERFACE", key: cur.slice(16) }]);
      }
      if (!/^\d+$/.test(d ?? "")) return perr(line, t, off + 1);
      return txn(line, "sonic_mclag_actioner", "PATCH", "/restconf/data/sonic-mclag:sonic-mclag/MCLAG_INTERFACE", { domain_id: Number(d), if_name: ifn, if_type: "PortChannel" }, [{ op: "set", table: "MCLAG_INTERFACE", key: `${d}|${ifn}`, fields: { if_type: "PortChannel" } }], cfg(st, `MCLAG_DOMAIN|${d}`) ? undefined : `%Error: MCLAG domain ${d} is not configured`);
    }
    if (k0 === "ip" && is(a[1], "access-group", 3)) {
      const name = a[2];
      if (!name || a[3]?.toLowerCase() !== "in") return perr(line, t, off + (name ? 3 : 2));
      const tbl = cfg(st, `ACL_TABLE|${name}`);
      const ports = (tbl?.ports ?? "").split(",").filter(Boolean);
      const next = no ? ports.filter((p) => p !== ifn) : [...new Set([...ports, ifn])];
      if (no && !ports.includes(ifn)) return { output: [`%Error: ACL ${name} is not applied to ${ifn}`] };
      const other = !no && cfgKeys(st, "ACL_TABLE|").find((k) => k !== `ACL_TABLE|${name}` && (cfg(st, k)!.ports ?? "").split(",").includes(ifn));
      return txn(line, "sonic_acl_actioner", "PATCH", "/restconf/data/openconfig-acl:acl/interfaces", { interface: [{ id: ifn, "ingress-acl-sets": { "ingress-acl-set": [{ "set-name": name, type: "ACL_IPV4" }] } }] }, [{ op: "set", table: "ACL_TABLE", key: name, fields: { ports: next.join(",") } }], !tbl ? `%Error: ACL ${name} does not exist (CVL: leafref ACL_TABLE|${name} missing)` : other ? `%Error: ${ifn} already has ingress ACL ${other.slice(10)}` : undefined);
    }
    if (k0 === "sflow" && is(a[1], "sampling-rate", 3) && isPort) {
      if (no) return txn(line, "sonic_sflow_actioner", "DELETE", `/restconf/data/sonic-sflow:sonic-sflow/SFLOW_SESSION/SFLOW_SESSION_LIST=${ifn}`, undefined, [{ op: "del", table: "SFLOW_SESSION", key: ifn }]);
      const r = Number(a[2]);
      if (!/^\d+$/.test(a[2] ?? "") || r < 256 || r > 8388608) return perr(line, t, off + 2);
      return txn(line, "sonic_sflow_actioner", "PATCH", "/restconf/data/sonic-sflow:sonic-sflow/SFLOW_SESSION", { ifname: ifn, sample_rate: r }, [{ op: "set", table: "SFLOW_SESSION", key: ifn, fields: { sample_rate: String(r), admin_state: "up" } }]);
    }
    return null;
  }

  if (mode.kind === "acl") {
    if (k0 !== "seq") return null;
    const seq = Number(a[1]);
    if (!/^\d+$/.test(a[1] ?? "") || seq < 1 || seq > 65534) return perr(line, t, off + 1);
    const key = `${mode.name}|RULE_${seq}`;
    if (no) {
      if (!cfg(st, `ACL_RULE|${key}`)) return { output: [`%Error: seq ${seq} does not exist`] };
      return txn(line, "sonic_acl_actioner", "DELETE", `/restconf/data/openconfig-acl:acl/acl-sets/acl-set=${mode.name},ACL_IPV4/acl-entries/acl-entry=${seq}`, undefined, [{ op: "del", table: "ACL_RULE", key }]);
    }
    const action = a[2]?.toLowerCase();
    if (action !== "permit" && action !== "deny") return perr(line, t, off + 2);
    const proto = a[3]?.toLowerCase();
    const protoNum: Record<string, string> = { ip: "", tcp: "6", udp: "17", icmp: "1" };
    if (proto === undefined || !(proto in protoNum)) return perr(line, t, off + 3);
    let i = 4;
    const addr = (): string | null => {
      const x = a[i]?.toLowerCase();
      if (x === "any") {
        i++;
        return "any";
      }
      if (x === "host") {
        const ip = a[i + 1];
        if (!ip || ip4(ip) === null) return null;
        i += 2;
        return `${ip}/32`;
      }
      if (a[i] && parsePrefix(a[i]) && !isV6(a[i])) return networkOf(a[i++]);
      return null;
    };
    const src = addr();
    if (!src) return perr(line, t, off + i);
    const dst = addr();
    if (!dst) return perr(line, t, off + i);
    let l4: string | undefined;
    if (a[i]) {
      if (a[i].toLowerCase() !== "eq" || (proto !== "tcp" && proto !== "udp") || !/^\d+$/.test(a[i + 1] ?? "") || Number(a[i + 1]) > 65535) return perr(line, t, off + i);
      l4 = a[i + 1];
      if (a.length > i + 2) return perr(line, t, off + i + 2);
    }
    const f: Row = { PRIORITY: String(65535 - seq), PACKET_ACTION: action === "permit" ? "FORWARD" : "DROP", IP_TYPE: "IPV4ANY" };
    if (protoNum[proto]) f.IP_PROTOCOL = protoNum[proto];
    if (src !== "any") f.SRC_IP = src;
    if (dst !== "any") f.DST_IP = dst;
    if (l4) f.L4_DST_PORT = l4;
    const ch: Change[] = [];
    if (cfg(st, `ACL_RULE|${key}`)) ch.push({ op: "del", table: "ACL_RULE", key });
    ch.push({ op: "set", table: "ACL_RULE", key, fields: f });
    return txn(line, "sonic_acl_actioner", "PATCH", `/restconf/data/openconfig-acl:acl/acl-sets/acl-set=${mode.name},ACL_IPV4/acl-entries`, { "acl-entry": [{ "sequence-id": seq, actions: { config: { "forwarding-action": action === "permit" ? "ACCEPT" : "DROP" } } }] }, ch);
  }

  if (mode.kind === "bgp") {
    const path = "/restconf/data/openconfig-network-instance:network-instances/network-instance=default/protocols/protocol=BGP,bgp/bgp";
    if (is(k0, "router-id", 3) && !no) {
      if (ip4(a[1] ?? "") === null) return perr(line, t, off + 1);
      return txn(line, "sonic_bgp_actioner", "PATCH", `${path}/global/config/router-id`, { "router-id": a[1] }, [{ op: "set", table: "BGP_GLOBALS", key: "default", fields: { router_id: a[1] } }]);
    }
    if (is(k0, "neighbor", 3)) {
      const ip = a[1];
      if (!ip || (ip4(ip) === null && !isV6(ip))) return perr(line, t, off + 1);
      if (no) {
        if (!cfg(st, `BGP_NEIGHBOR|default|${ip}`)) return { output: [`%Error: neighbor ${ip} not configured`] };
        return txn(line, "sonic_bgp_actioner", "DELETE", `${path}/neighbors/neighbor=${ip}`, undefined, [{ op: "del", table: "BGP_NEIGHBOR", key: `default|${ip}` }]);
      }
      if (!is(a[2], "remote-as", 3) || !/^\d+$/.test(a[3] ?? "")) return perr(line, t, off + 2);
      return txn(line, "sonic_bgp_actioner", "PATCH", `${path}/neighbors`, { neighbor: [{ "neighbor-address": ip, config: { "peer-as": Number(a[3]) } }] }, [{ op: "set", table: "BGP_NEIGHBOR", key: `default|${ip}`, fields: { asn: a[3], admin_status: "up" } }]);
    }
    return null;
  }

  if (mode.kind === "ospf") {
    if (is(k0, "router-id", 3) && !no) {
      if (ip4(a[1] ?? "") === null) return perr(line, t, off + 1);
      return txn(line, "sonic_ospf_actioner", "PATCH", "/restconf/data/sonic-ospfv2:sonic-ospfv2/OSPFV2_ROUTER", { router_id: a[1] }, [{ op: "set", table: "OSPFV2_ROUTER", key: "default", fields: { router_id: a[1] } }]);
    }
    if (is(k0, "network", 3)) {
      if (!parsePrefix(a[1] ?? "") || !is(a[2], "area", 2) || !a[3]) return perr(line, t, off + (parsePrefix(a[1] ?? "") ? 2 : 1));
      const area = /^\d+$/.test(a[3]) ? `0.0.0.${a[3]}` : a[3];
      const key = `default|${area}|${networkOf(a[1])}`;
      return txn(line, "sonic_ospf_actioner", "PATCH", "/restconf/data/sonic-ospfv2:sonic-ospfv2/OSPFV2_ROUTER_AREA_NETWORK", { area, prefix: a[1] }, [{ op: no ? "del" : "set", table: "OSPFV2_ROUTER_AREA_NETWORK", key, fields: {} }]);
    }
    return null;
  }

  if (mode.kind === "vxlan") {
    const name = mode.name;
    if (is(k0, "source-ip", 3) && !no) {
      if (ip4(a[1] ?? "") === null) return perr(line, t, off + 1);
      const cur = cfg(st, `VXLAN_TUNNEL|${name}`);
      if (cur && cur.src_ip !== a[1]) return { output: ["%Error: source-ip cannot be changed while the VTEP exists"] };
      return txn(line, "sonic_vxlan_actioner", "PATCH", "/restconf/data/sonic-vxlan:sonic-vxlan/VXLAN_TUNNEL", { name, src_ip: a[1] }, [{ op: "set", table: "VXLAN_TUNNEL", key: name, fields: { src_ip: a[1] } }], cfgKeys(st, "VXLAN_TUNNEL|").some((k) => k !== `VXLAN_TUNNEL|${name}`) ? "%Error: Only one VTEP is supported" : undefined);
    }
    if (k0 === "map" && is(a[1], "vni", 2)) {
      const vni = a[2];
      const vid = a[4];
      if (!/^\d+$/.test(vni ?? "") || Number(vni) < 1 || Number(vni) > 16777215) return perr(line, t, off + 2);
      if (a[3]?.toLowerCase() !== "vlan" || !/^\d+$/.test(vid ?? "")) return perr(line, t, off + 3);
      const key = `${name}|map_${vni}_Vlan${vid}`;
      if (no) {
        if (!cfg(st, `VXLAN_TUNNEL_MAP|${key}`)) return { output: ["%Error: map not found"] };
        return txn(line, "sonic_vxlan_actioner", "DELETE", "/restconf/data/sonic-vxlan:sonic-vxlan/VXLAN_TUNNEL_MAP", undefined, [{ op: "del", table: "VXLAN_TUNNEL_MAP", key }]);
      }
      const cvl = !cfg(st, `VXLAN_TUNNEL|${name}`)
        ? `%Error: configure source-ip on ${name} first`
        : !cfg(st, `VLAN|Vlan${vid}`)
          ? `%Error: Vlan${vid} does not exist (CVL: leafref VLAN|Vlan${vid})`
          : cfgKeys(st, "VXLAN_TUNNEL_MAP|").some((k) => k.includes(`map_${vni}_`) || k.endsWith(`_Vlan${vid}`))
            ? "%Error: VNI or VLAN already mapped"
            : undefined;
      return txn(line, "sonic_vxlan_actioner", "PATCH", "/restconf/data/sonic-vxlan:sonic-vxlan/VXLAN_TUNNEL_MAP", { name: key, vni: Number(vni), vlan: `Vlan${vid}` }, [{ op: "set", table: "VXLAN_TUNNEL_MAP", key, fields: { vni, vlan: `Vlan${vid}` } }], cvl);
    }
    return null;
  }

  if (mode.kind === "mclag") {
    const d = mode.domain;
    const field = is(k0, "source-ip", 3) ? "source_ip" : is(k0, "peer-ip", 3) ? "peer_ip" : is(k0, "peer-link", 6) ? "peer_link" : null;
    if (!field || no) return null;
    let val = a[1];
    if (field === "peer_link") {
      const p = parseIf(a, 1);
      if (!p || p[0].startsWith("Vlan")) return perr(line, t, off + 1);
      val = p[0];
    } else if (ip4(val ?? "") === null) return perr(line, t, off + 1);
    const cvl = field === "peer_link" && val.startsWith("Ethernet") && !PORT_NAMES.includes(val) ? `%Error: ${val} does not exist` : undefined;
    return txn(line, "sonic_mclag_actioner", "PATCH", `/restconf/data/sonic-mclag:sonic-mclag/MCLAG_DOMAIN/MCLAG_DOMAIN_LIST=${d}`, { [field]: val }, [{ op: "set", table: "MCLAG_DOMAIN", key: d, fields: { [field]: val } }], cvl);
  }
  return null;
}

/** CVL-style checks shared by access/trunk: VLAN must exist, port must be L2-capable. */
function l2Check(st: SimState, ifn: string, vids: number[]): string | undefined {
  const missing = vids.find((x) => !cfg(st, `VLAN|Vlan${x}`));
  if (missing) return `%Error: Vlan${missing} is not configured (CVL: leafref VLAN_MEMBER → VLAN|Vlan${missing} missing)`;
  if (ifn.startsWith("Ethernet") && lagOf(st, ifn)) return `%Error: ${ifn} is a member of ${lagOf(st, ifn)} — configure VLANs on the PortChannel`;
  if (addrsOf(st, ifn).length) return `%Error: ${ifn} has an IP address (L3) — remove it before making it a switchport`;
  return undefined;
}

/* ================================================================= exec */

const pad = (s: string | number, n: number) => String(s).padEnd(n);
const glob = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);

function execCmd(st: SimState, v: VendorProfile, line: string, t: string[]): CliOut {
  const w = (i: number) => (t[i] ?? "").toLowerCase();
  if (is(w(0), "configure", 4)) {
    if (t.length > 1 && !is(w(1), "terminal", 1)) return perr(line, t, 1);
    return { output: [], mode: CONFIG };
  }
  if (w(0) === "write" && is(w(1), "memory", 3)) return { output: ["Saving CONFIG_DB to /etc/sonic/config_db.json (simulated)"] };
  if (w(0) === "clear" && is(w(1), "counters", 4)) return { output: ["Counters cleared"], clearCounters: true };
  if (w(0) === "sonic-db-cli") return dbCli(st, line, t);
  if (w(0) === "tcpdump") {
    const o = parseTcpdump(line);
    if ("error" in o) return { output: [o.error], parseError: false };
    const caps = st.observations.filter((x) => matchObs(x, o, ["cpu"]));
    return {
      output: [
        `tcpdump: listening on ${o.iface}, link-type EN10MB (Ethernet), snapshot length 262144 bytes`,
        ...caps.slice(-(o.count ?? 20)).flatMap((x) => formatObs(x, o).split("\n")),
        `${caps.reduce((a, x) => a + x.count, 0)} packets captured (recent buffer)`,
        "# Only CPU-bound (trapped/copied) and CPU-originated packets reach a netdev. Hardware-forwarded traffic is invisible here.",
      ],
    };
  }
  if (w(0) === "bcmcmd" || w(0) === "asic-dump") {
    if (w(0) === "bcmcmd" && v.id !== "broadcom") return { output: ["bcmcmd: not available on this platform (Marvell) — use asic-dump"] };
    const arg = t.slice(1).join(" ").replace(/"/g, "").toLowerCase();
    const which = /vlan/.test(arg) ? "vlan" : /l2|fdb/.test(arg) ? "fdb" : /defip|route/.test(arg) ? "route" : /l3table|neigh|host/.test(arg) ? "neigh" : /fp|acl/.test(arg) ? "acl" : /trap|rx|copp/.test(arg) ? "trap" : /port|ps/.test(arg) ? "port" : "";
    if (!which) return { output: [`usage: ${w(0)} <vlan|fdb|route|neigh|acl|trap|port>`] };
    return { output: asicDump(st, which) };
  }
  if (w(0) === "dump" && w(1) === "state" && t[2]) {
    const name = t.slice(2).join(" ").split(" ").pop()!;
    const out: string[] = [];
    for (const db of ["CONFIG_DB", "APPL_DB", "STATE_DB", "ASIC_DB"] as DbName[]) {
      const keys = keysOf(st, db).filter((k) => k.includes(name) || (db === "ASIC_DB" && name.startsWith("Ethernet") && k.includes(portOid(name))));
      out.push(`${db}:`, ...(keys.length ? keys.map((k) => `  ${k}  ${JSON.stringify(getRow(st, db, k))}`) : ["  (none)"]));
    }
    return { output: out };
  }
  if (!is(w(0), "show", 2)) return perr(line, t, 0);
  const s1 = w(1);
  const s2 = w(2);
  if (s1 === "vlan") return { output: showVlan(st) };
  if (s1 === "mac") return { output: showMac(st) };
  if (s1 === "ip" && is(s2, "route", 2)) return { output: showRoute(st) };
  if (s1 === "ip" && is(s2, "arp", 2)) return { output: showNeigh(st, false) };
  if (s1 === "ipv6" && is(s2, "neighbors", 2)) return { output: showNeigh(st, true) };
  if (is(s1, "interface", 3) && is(s2, "status", 2)) return { output: showIntStatus(st) };
  if (is(s1, "interface", 3) && is(s2, "counters", 2)) return { output: showCounters(st) };
  if (is(s1, "running-configuration", 3)) return { output: showRun(st) };
  if (s1 === "lldp") return { output: showLldp(st) };
  if (s1 === "sflow") return { output: showSflow(st) };
  if (s1 === "ip" && is(s2, "access-lists", 3)) return { output: showAcl(st) };
  if (s1 === "queue") return { output: showQueue(st, t[3]) };
  if ((s1 === "ip" && s2 === "bgp") || s1 === "bgp") return { output: showBgp(st) };
  if (s1 === "ip" && s2 === "ospf") return { output: showOspf(st) };
  if (s1 === "mclag") return { output: showMclag(st) };
  if (s1 === "vxlan") return { output: showVxlan(st) };
  if (is(s1, "portchannel", 4)) return { output: showLag(st) };
  if (is(s1, "platform", 4)) return { output: showPlatform(st, s2) };
  if (is(s1, "version", 3)) return { output: [`SONiC Software Version: SONiC.202405-sim (educational simulator)`, `Platform: ${getRow(st, "CONFIG_DB", "DEVICE_METADATA|localhost")?.platform ?? "-"}`, `ASIC: ${v.asic}`, `CPU: ${v.cpu}`, `SAI: ${v.saiLib}`, `Kernel driver: ${v.kernelDriver}`] };
  return perr(line, t, 1);
}

function dbCli(st: SimState, line: string, t: string[]): CliOut {
  const db = t[1]?.toUpperCase() as DbName;
  if (!DB_NAMES.includes(db) || db.startsWith("HW_") || db === "KERNEL" || db === "DAEMON") return { output: ["usage: sonic-db-cli <CONFIG_DB|APPL_DB|STATE_DB|ASIC_DB|COUNTERS_DB> keys <pattern> | hgetall <key>"] };
  const op = t[2]?.toLowerCase();
  const arg = t.slice(3).join(" ").replace(/^['"]|['"]$/g, "");
  if (op === "keys") {
    const re = glob(arg || "*");
    const keys = keysOf(st, db).filter((k) => re.test(k)).sort();
    return { output: keys.length ? keys.map((k, i) => `${i + 1}) "${k}"`) : ["(empty array)"] };
  }
  if (op === "hgetall") {
    const r = getRow(st, db, arg);
    return { output: r ? Object.entries(r).flatMap(([k, x]) => [`"${k}"`, `"${x}"`]) : ["(empty array)"] };
  }
  return perr(line, t, 2);
}

function asicDump(st: SimState, which: string): string[] {
  const rows = (db: DbName) => keysOf(st, db).sort().map((k) => `${pad(k, 34)} ${Object.entries(getRow(st, db, k)!).map(([a, b]) => `${a}=${b}`).join(" ")}`);
  const map: Record<string, DbName> = { vlan: "HW_VLAN", fdb: "HW_FDB", route: "HW_ROUTE", neigh: "HW_NEIGH", acl: "HW_ACL", trap: "HW_TRAP", port: "HW_PORT" };
  const r = rows(map[which]);
  return [`# simulated ASIC ${which} table (read directly from the hardware model, not from any DB)`, ...(r.length ? r : ["(empty)"])];
}

function showVlan(st: SimState): string[] {
  const out = ["Q: A - Access (Untagged), T - Tagged", `${pad("NUM", 8)}${pad("Status", 10)}${pad("Q Ports", 0)}`];
  const vlans = cfgKeys(st, "VLAN|").map((k) => k.slice(5)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
  for (const name of vlans) {
    const mem = cfgKeys(st, `VLAN_MEMBER|${name}|`).map((k) => ({ p: k.split("|")[2], m: cfg(st, k)!.tagging_mode }));
    const status = getRow(st, "STATE_DB", `VLAN_TABLE|${name}`)?.state === "ok" ? "Active" : "Inactive";
    if (!mem.length) out.push(`${pad(name.slice(4), 8)}${pad(status, 10)}`);
    mem.forEach((x, i) => out.push(`${pad(i ? "" : name.slice(4), 8)}${pad(i ? "" : status, 10)}${x.m === "tagged" ? "T" : "A"}  ${x.p}`));
  }
  if (!vlans.length) out.push("(no VLANs configured)");
  return out;
}

function showMac(st: SimState): string[] {
  const out = [`${pad("VLAN", 8)}${pad("MAC-ADDRESS", 20)}${pad("TYPE", 10)}INTERFACE`];
  const keys = keysOf(st, "ASIC_DB", "ASIC_STATE:SAI_OBJECT_TYPE_FDB_ENTRY:");
  for (const k of keys) {
    const j = JSON.parse(k.slice("ASIC_STATE:SAI_OBJECT_TYPE_FDB_ENTRY:".length)) as { bvid: string; mac: string };
    const r = getRow(st, "ASIC_DB", k)!;
    const port = r.SAI_FDB_ENTRY_ATTR_ENDPOINT_IP ? `VTEP ${r.SAI_FDB_ENTRY_ATTR_ENDPOINT_IP}` : bridgePortName(r.SAI_FDB_ENTRY_ATTR_BRIDGE_PORT_ID);
    out.push(`${pad(oidNum(j.bvid), 8)}${pad(j.mac.toLowerCase(), 20)}${pad(r.SAI_FDB_ENTRY_ATTR_TYPE?.includes("STATIC") ? "static" : "dynamic", 10)}${port}`);
  }
  out.push(`Total number of entries ${keys.length}`);
  return out;
}

function showRoute(st: SimState): string[] {
  const out = ["Codes: C - connected, S - static, B - BGP, O - OSPF", "       > - selected route, * - FIB route, q - queued (not yet in ASIC)", ""];
  const code: Record<string, string> = { connected: "C", static: "S", bgp: "B", ospf: "O" };
  for (const k of keysOf(st, "DAEMON", "frr|rib|").sort()) {
    const r = getRow(st, "DAEMON", k)!;
    const pfx = k.slice(8);
    const inactive = r.selected === "inactive";
    const queued = !inactive && r.proto !== "connected" && st.pendingRoutes.some((p) => p.prefix === pfx);
    out.push(`${code[r.proto] ?? "?"}${inactive ? "  " : queued ? ">q" : ">*"} ${pfx} ${r.proto === "connected" ? `is directly connected, ${r.via}` : `via ${r.via}`}${inactive ? " (inactive)" : ""}`);
  }
  if (out.length === 3) out.push("(no routes)");
  return out;
}

function showNeigh(st: SimState, v6: boolean): string[] {
  const out = [`${pad("Address", 26)}${pad("Hardware address", 20)}${pad("Interface", 12)}${pad("Egress Interface", 18)}State`];
  for (const k of keysOf(st, "KERNEL", "neigh|")) {
    const ip = k.slice(6);
    if (isV6(ip) !== v6) continue;
    const r = getRow(st, "KERNEL", k)!;
    const vid = r.dev.startsWith("Vlan") ? r.dev.slice(4) : "";
    const eg = vid ? getRow(st, "HW_FDB", `${vid}|${r.lladdr}`)?.port ?? "-" : r.dev;
    out.push(`${pad(ip, 26)}${pad(r.lladdr || "(incomplete)", 20)}${pad(r.dev, 12)}${pad(eg, 18)}${r.state}`);
  }
  return out;
}

function showIntStatus(st: SimState): string[] {
  const out = [`${pad("Name", 14)}${pad("Description", 16)}${pad("Oper", 6)}${pad("Admin", 7)}${pad("Speed", 7)}${pad("MTU", 6)}Alias`];
  for (const p of PORT_NAMES) {
    const a = getRow(st, "APPL_DB", `PORT_TABLE:${p}`) ?? {};
    out.push(`${pad(p, 14)}${pad(a.description || "-", 16)}${pad(a.oper_status ?? "down", 6)}${pad(a.admin_status ?? "-", 7)}${pad(`${Number(a.speed ?? 0) / 1000}G`, 7)}${pad(a.mtu ?? "-", 6)}${a.alias ?? ""}`);
  }
  for (const k of keysOf(st, "APPL_DB", "LAG_TABLE:")) {
    const a = getRow(st, "APPL_DB", k)!;
    out.push(`${pad(k.slice(10), 14)}${pad("-", 16)}${pad(a.oper_status ?? "down", 6)}${pad(a.admin_status ?? "up", 7)}${pad("-", 7)}${pad(a.mtu ?? "9100", 6)}`);
  }
  return out;
}

function showCounters(st: SimState): string[] {
  const out = [`${pad("IFACE", 14)}${pad("STATE", 7)}${pad("RX_OK", 12)}${pad("RX_DRP", 10)}${pad("TX_OK", 12)}TX_DRP`];
  for (const p of PORT_NAMES) {
    const c = getRow(st, "COUNTERS_DB", `COUNTERS:${portOid(p)}`);
    const oper = getRow(st, "APPL_DB", `PORT_TABLE:${p}`)?.oper_status === "up" ? "U" : "D";
    if (!c && oper === "D") continue;
    out.push(`${pad(p, 14)}${pad(oper, 7)}${pad(c?.SAI_PORT_STAT_IF_IN_UCAST_PKTS ?? 0, 12)}${pad(c?.SAI_PORT_STAT_IF_IN_DISCARDS ?? 0, 10)}${pad(c?.SAI_PORT_STAT_IF_OUT_UCAST_PKTS ?? 0, 12)}${c?.SAI_PORT_STAT_IF_OUT_DISCARDS ?? 0}`);
  }
  out.push("# from COUNTERS_DB (flex-counter poll of the ASIC)");
  return out;
}

export function showRun(st: SimState): string[] {
  const out: string[] = ["!", "hostname sonic", "!"];
  const vlans = cfgKeys(st, "VLAN|").map((k) => k.slice(5)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
  for (const n of vlans) {
    out.push(`interface Vlan${n.slice(4)}`);
    for (const a of addrsOf(st, n)) out.push(` ${isV6(a) ? "ipv6" : "ip"} address ${a}`);
    out.push("!");
  }
  for (const pc of cfgKeys(st, "PORTCHANNEL|").map((k) => k.slice(12))) out.push(...intfBlock(st, pc));
  for (const p of PORT_NAMES) {
    const b = intfBlock(st, p);
    if (b.length > 2) out.push(...b);
  }
  for (const k of cfgKeys(st, "STATIC_ROUTE|")) out.push(`ip route ${k.split("|")[2]} ${cfg(st, k)!.nexthop}`);
  for (const k of cfgKeys(st, "ACL_TABLE|")) {
    const n = k.slice(10);
    out.push(`ip access-list ${n}`);
    for (const r of cfgKeys(st, `ACL_RULE|${n}|RULE_`).sort((a, b) => Number(a.split("_").pop()) - Number(b.split("_").pop()))) {
      const f = cfg(st, r)!;
      const pr = ({ "6": "tcp", "17": "udp", "1": "icmp" } as Record<string, string>)[f.IP_PROTOCOL ?? ""] ?? "ip";
      const ad = (x?: string) => (!x ? "any" : x.endsWith("/32") ? `host ${x.slice(0, -3)}` : x);
      out.push(` seq ${r.split("_").pop()} ${f.PACKET_ACTION === "DROP" ? "deny" : "permit"} ${pr} ${ad(f.SRC_IP)} ${ad(f.DST_IP)}${f.L4_DST_PORT ? ` eq ${f.L4_DST_PORT}` : ""}`);
    }
    out.push("!");
  }
  const sf = cfg(st, "SFLOW|global");
  for (const k of cfgKeys(st, "SFLOW_COLLECTOR|")) out.push(`sflow collector ${cfg(st, k)!.collector_ip} ${cfg(st, k)!.collector_port}`);
  if (sf?.admin_state === "up") out.push("sflow enable");
  const bgp = cfg(st, "BGP_GLOBALS|default");
  if (bgp) {
    out.push(`router bgp ${bgp.local_asn}`);
    if (bgp.router_id) out.push(` router-id ${bgp.router_id}`);
    for (const k of cfgKeys(st, "BGP_NEIGHBOR|default|")) out.push(` neighbor ${k.split("|")[2]} remote-as ${cfg(st, k)!.asn}`);
    out.push("!");
  }
  if (cfg(st, "OSPFV2_ROUTER|default")) {
    out.push("router ospf");
    for (const k of cfgKeys(st, "OSPFV2_ROUTER_AREA_NETWORK|")) out.push(` network ${k.split("|")[3]} area ${k.split("|")[2]}`);
    out.push("!");
  }
  for (const k of cfgKeys(st, "VXLAN_TUNNEL|")) {
    const n = k.slice(13);
    out.push(`interface vxlan ${n}`, ` source-ip ${cfg(st, k)!.src_ip}`);
    for (const m of cfgKeys(st, `VXLAN_TUNNEL_MAP|${n}|`)) out.push(` map vni ${cfg(st, m)!.vni} vlan ${cfg(st, m)!.vlan.slice(4)}`);
    out.push("!");
  }
  for (const k of cfgKeys(st, "MIRROR_SESSION|")) {
    const f = cfg(st, k)!;
    out.push(`mirror-session ${k.slice(15)} destination ${f.dst_port} source ${f.src_port} direction ${f.direction.toLowerCase()}`);
  }
  for (const k of cfgKeys(st, "MCLAG_DOMAIN|")) {
    const f = cfg(st, k)!;
    out.push(`mclag domain ${k.slice(13)}`, ...(f.source_ip ? [` source-ip ${f.source_ip}`] : []), ...(f.peer_ip ? [` peer-ip ${f.peer_ip}`] : []), ...(f.peer_link ? [` peer-link ${f.peer_link}`] : []), "!");
  }
  return out;
}

function intfBlock(st: SimState, p: string): string[] {
  const out = [`interface ${p}`];
  const port = cfg(st, `PORT|${p}`);
  if (port?.description) out.push(` description ${port.description}`);
  if (port && port.speed !== "100000") out.push(` speed ${port.speed}`);
  const mem = memberships(st, p);
  const acc = mem.find((m) => m.mode === "untagged");
  if (acc) out.push(` switchport access Vlan ${acc.vlan.slice(4)}`);
  const tr = mem.filter((m) => m.mode === "tagged").map((m) => m.vlan.slice(4));
  if (tr.length) out.push(` switchport trunk allowed Vlan ${tr.join(",")}`);
  for (const a of addrsOf(st, p)) out.push(` ${isV6(a) ? "ipv6" : "ip"} address ${a}`);
  const lag = lagOf(st, p);
  if (lag) out.push(` channel-group ${lag.slice(11)}`);
  const ml = cfgKeys(st, "MCLAG_INTERFACE|").find((k) => k.endsWith(`|${p}`));
  if (ml) out.push(` mclag ${ml.split("|")[1]}`);
  const acl = cfgKeys(st, "ACL_TABLE|").find((k) => (cfg(st, k)!.ports ?? "").split(",").includes(p));
  if (acl) out.push(` ip access-group ${acl.slice(10)} in`);
  const sf = cfg(st, `SFLOW_SESSION|${p}`);
  if (sf) out.push(` sflow sampling-rate ${sf.sample_rate}`);
  if (port?.admin_status === "down") out.push(" shutdown");
  out.push("!");
  return out;
}

function showLldp(st: SimState): string[] {
  const out = [`${pad("LocalPort", 12)}${pad("RemoteDevice", 20)}${pad("RemotePortID", 16)}${pad("Capability", 12)}RemoteChassisID`];
  for (const k of keysOf(st, "APPL_DB", "LLDP_ENTRY_TABLE:")) {
    const r = getRow(st, "APPL_DB", k)!;
    out.push(`${pad(k.slice(17), 12)}${pad(r.lldp_rem_sys_name, 20)}${pad(r.lldp_rem_port_id, 16)}${pad("BR", 12)}${r.lldp_rem_chassis_id}`);
  }
  return out;
}

function showSflow(st: SimState): string[] {
  const g = cfg(st, "SFLOW|global");
  const out = [`sFlow Global Information:`, `  sFlow Admin State:  ${g?.admin_state ?? "down"}`, `  sFlow Polling Interval: ${g?.polling_interval ?? "20"}`, `  ${cfgKeys(st, "SFLOW_COLLECTOR|").length} Collector(s) configured:`];
  for (const k of cfgKeys(st, "SFLOW_COLLECTOR|")) out.push(`    Name: ${k.slice(16)}  IP addr: ${cfg(st, k)!.collector_ip}  UDP port: ${cfg(st, k)!.collector_port}`);
  out.push("", `${pad("Interface", 14)}${pad("Admin", 8)}Sampling Rate (APPL_DB)`);
  for (const k of keysOf(st, "APPL_DB", "SFLOW_SESSION_TABLE:")) {
    const r = getRow(st, "APPL_DB", k)!;
    if (cfg(st, `SFLOW_SESSION|${k.slice(20)}`)) out.push(`${pad(k.slice(20), 14)}${pad(r.admin_state, 8)}${r.sample_rate}`);
  }
  const dflt = keysOf(st, "APPL_DB", "SFLOW_SESSION_TABLE:").filter((k) => !cfg(st, `SFLOW_SESSION|${k.slice(20)}`)).length;
  if (dflt) out.push(`(${dflt} other ports use the speed-based default rate)`);
  out.push("", `samples=${st.counters.sflowSamples} datagrams=${st.counters.sflowDatagrams}`);
  return out;
}

function showAcl(st: SimState): string[] {
  const out: string[] = [];
  for (const k of cfgKeys(st, "ACL_TABLE|")) {
    const n = k.slice(10);
    out.push(`ip access-list ${n}  (applied: ${cfg(st, k)!.ports || "none"})`);
    const hw = keysOf(st, "HW_ACL").filter((h) => getRow(st, "HW_ACL", h)?.table === aclTableOid(n));
    for (const r of cfgKeys(st, `ACL_RULE|${n}|`).sort((a, b) => Number(cfg(st, b)!.PRIORITY) - Number(cfg(st, a)!.PRIORITY))) {
      const rule = r.slice(9);
      const f = cfg(st, r)!;
      const hits = st.counters.acl[rule] ?? 0;
      const inHw = hw.some((h) => getRow(st, "HW_ACL", h)?.rule === rule);
      out.push(`  ${pad(rule.split("|")[1], 14)}${pad(f.PACKET_ACTION, 9)}${pad(`prio ${f.PRIORITY}`, 11)}${pad(`(${hits} matches)`, 16)}${inHw ? "" : "  ** not in TCAM **"}`);
    }
  }
  return out.length ? out : ["(no ACLs)"];
}

function showQueue(st: SimState, port?: string): string[] {
  const out = [`${pad("Port", 14)}${pad("TxQ", 8)}${pad("Counter/pkts", 14)}Drop/pkts`];
  if (port?.toUpperCase() === "CPU") {
    for (const [k, q] of Object.entries(st.counters.cpu)) out.push(`${pad("CPU", 14)}${pad(k, 24)}${pad(q.pkts, 14)}${q.drops}`);
    return out;
  }
  for (const [k, q] of Object.entries(st.counters.queues)) {
    const [p, n] = k.split("|");
    if (port && p !== port) continue;
    out.push(`${pad(p, 14)}${pad(`UC${n}`, 8)}${pad(q.pkts, 14)}${q.drops}`);
  }
  return out;
}

function showBgp(st: SimState): string[] {
  const g = getRow(st, "DAEMON", "bgp|global");
  if (!g) return ["% BGP instance not found"];
  const out = [`BGP router identifier ${g.router_id || "-"}, local AS number ${g.asn}`, `${pad("Neighbor", 18)}${pad("AS", 10)}${pad("State/PfxRcd", 14)}`];
  for (const k of keysOf(st, "DAEMON", "bgp|neighbor|")) {
    const r = getRow(st, "DAEMON", k)!;
    out.push(`${pad(k.slice(13), 18)}${pad(r.remote_as, 10)}${r.state === "Established" ? r.pfx_rcvd : r.state}`);
  }
  return out;
}

function showOspf(st: SimState): string[] {
  const out = [`${pad("Neighbor ID", 18)}${pad("State", 12)}Area`];
  for (const k of keysOf(st, "DAEMON", "ospf|neighbor|")) out.push(`${pad(k.slice(14), 18)}${pad(getRow(st, "DAEMON", k)!.state, 12)}${getRow(st, "DAEMON", k)!.area}`);
  return out;
}

function showMclag(st: SimState): string[] {
  const out: string[] = [];
  for (const k of keysOf(st, "DAEMON", "mclag|")) {
    if (k.startsWith("mclag|redirect")) continue;
    const r = getRow(st, "DAEMON", k)!;
    const d = k.slice(6);
    const c = cfg(st, `MCLAG_DOMAIN|${d}`) ?? {};
    out.push(`Domain ID: ${d}`, `Session status: ${r.session}`, `Role: ${r.role ?? "-"}`, `Source IP: ${c.source_ip ?? "-"}  Peer IP: ${c.peer_ip ?? "-"}  Peer link: ${c.peer_link ?? "-"}`);
    for (const m of cfgKeys(st, `MCLAG_INTERFACE|${d}|`)) {
      const lag = m.split("|")[2];
      out.push(`  ${pad(lag, 16)}local: ${getRow(st, "APPL_DB", `LAG_TABLE:${lag}`)?.oper_status ?? "down"}`);
    }
  }
  const moved = keysOf(st, "DAEMON", "mclag|redirect|");
  if (moved.length) out.push(`MACs redirected to peer-link: ${moved.map((k) => k.split("|")[3]).join(", ")}`);
  return out.length ? out : ["(no MCLAG domain)"];
}

function showVxlan(st: SimState): string[] {
  const out: string[] = [];
  for (const k of cfgKeys(st, "VXLAN_TUNNEL|")) out.push(`VTEP ${k.slice(13)}  source ${cfg(st, k)!.src_ip}  hw: ${getRow(st, "HW_TUNNEL", "vtep") ? "programmed" : "missing"}`);
  for (const k of cfgKeys(st, "VXLAN_TUNNEL_MAP|")) out.push(`  VNI ${cfg(st, k)!.vni} ↔ ${cfg(st, k)!.vlan}`);
  const remote = new Set(keysOf(st, "HW_FDB").map((k) => getRow(st, "HW_FDB", k)!.port).filter((p) => p.startsWith("VTEP:")));
  if (remote.size) out.push(`Remote VTEPs (learned): ${[...remote].map((r) => r.slice(5)).join(", ")}`);
  return out.length ? out : ["(no VXLAN)"];
}

function showLag(st: SimState): string[] {
  const out = [`${pad("Team Dev", 16)}${pad("Protocol", 12)}Ports`];
  for (const k of cfgKeys(st, "PORTCHANNEL|")) {
    const n = k.slice(12);
    const oper = getRow(st, "APPL_DB", `LAG_TABLE:${n}`)?.oper_status === "up" ? "U" : "D";
    const mem = cfgKeys(st, `PORTCHANNEL_MEMBER|${n}|`).map((m) => {
      const p = m.split("|")[2];
      return `${p}(${getRow(st, "APPL_DB", `LAG_MEMBER_TABLE:${n}:${p}`)?.status === "enabled" && getRow(st, "HW_PORT", p)?.oper === "up" ? "S" : "D"})`;
    });
    out.push(`${pad(`${n}(${oper})`, 16)}${pad("LACP(A)", 12)}${mem.join(" ") || "-"}`);
  }
  return out;
}

function showPlatform(st: SimState, what: string): string[] {
  if (is(what, "temperature", 2)) return [`${pad("Sensor", 10)}${pad("Temperature", 14)}High TH`, ...keysOf(st, "STATE_DB", "TEMPERATURE_INFO|").map((k) => `${pad(k.slice(17), 10)}${pad(getRow(st, "STATE_DB", k)!.temperature, 14)}${getRow(st, "STATE_DB", k)!.high_threshold}`)];
  if (is(what, "fan", 2)) return [`${pad("FAN", 8)}${pad("Speed", 8)}Direction`, ...keysOf(st, "STATE_DB", "FAN_INFO|").map((k) => `${pad(k.slice(9), 8)}${pad(getRow(st, "STATE_DB", k)!.speed + "%", 8)}${getRow(st, "STATE_DB", k)!.direction}`)];
  if (is(what, "psustatus", 2)) return keysOf(st, "STATE_DB", "PSU_INFO|").map((k) => `${pad(k.slice(9), 8)} OK  ${getRow(st, "STATE_DB", k)!.power} W`);
  return ["usage: show platform temperature | fan | psustatus"];
}
