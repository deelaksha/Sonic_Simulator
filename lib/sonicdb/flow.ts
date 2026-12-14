/**
 * Where a configuration change goes inside SONiC. The path of each CONFIG_DB table is taken from
 * the sources: who subscribes to it (sonic-swss cfgmgr/*mgrd.cpp, orchagent/orchdaemon.cpp,
 * mclagsyncd, sonic-host-services hostcfgd, sonic-frr-mgmt-framework frrcfgd.py) and what that
 * program writes next. The entries shown at each step are the real differences of the databases.
 */
import { Device } from "../models/device";
import { DbChange, Place, placeRows } from "./explain";

const PLACES: Place[] = ["CONFIG_DB", "APPL_DB", "ASIC_DB", "STATE_DB", "Linux kernel", "Switching chip"];

/** Counters that move by themselves are not an effect of a change. */
const LIVE = new Set(["packets"]);

export function effectsOf(before: Device, after: Device): DbChange[] {
  const out: DbChange[] = [];
  for (const db of PLACES) {
    const [a, b] = [placeRows(before, db), placeRows(after, db)];
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const [x, y] = [a.get(key), b.get(key)];
      const fields = [...new Set([...Object.keys(x ?? {}), ...Object.keys(y ?? {})])].filter((f) => x?.[f] !== y?.[f] && !LIVE.has(f)).map((field) => ({ field, before: x?.[field], after: y?.[field] }));
      if (x && y && !fields.length) continue;
      out.push({ db, key, op: !x ? "added" : !y ? "removed" : "modified", fields });
    }
  }
  return out;
}

interface Path {
  id: string;
  /** CONFIG_DB tables that take it. */
  tables: RegExp;
  /** Program that reads them, and what it does. */
  reader: string;
  does: string;
  appl?: RegExp;
  kernel?: RegExp;
  /** Part of orchagent. Missing: the change never gets to the chip by itself. */
  orch?: string;
  asic?: RegExp;
  chip?: RegExp;
  state?: RegExp;
  /** Said where the path ends, or what the simulator does not show. */
  note?: string;
}

const NOT_LISTED = "The simulator applies this to packets, but does not list its SAI objects in ASIC_DB.";
const PATHS: Path[] = [
  { id: "VLAN", tables: /^VLAN(_MEMBER)?$/, reader: "vlanmgrd", does: "adds the VLAN to the kernel bridge and writes APPL_DB", appl: /^VLAN(_MEMBER)?_TABLE/, orch: "portsorch", asic: /_(VLAN|VLAN_MEMBER|BRIDGE_PORT):/, chip: /^VLAN\|/, state: /^VLAN/ },
  { id: "Port", tables: /^PORT$/, reader: "portmgrd", does: "sets the kernel interface and writes APPL_DB", appl: /^(PORT_TABLE|INTF_TABLE|ROUTE_TABLE)/, kernel: /^(LINK|ROUTE)/, orch: "portsorch", asic: /_(PORT|HOSTIF|ROUTE_ENTRY|NEXT_HOP|NEIGHBOR_ENTRY):/, chip: /^L3/, state: /^PORT/ },
  { id: "Interface address", tables: /^(INTERFACE|VLAN_INTERFACE|PORTCHANNEL_INTERFACE|LOOPBACK_INTERFACE|VLAN_SUB_INTERFACE|SAG|SAG_GLOBAL)$/, reader: "intfmgrd", does: "gives the address to the kernel interface and writes APPL_DB", appl: /^(INTF_TABLE|ROUTE_TABLE)/, kernel: /^(ADDRESS|ROUTE|LINK)/, orch: "intfsorch and routeorch", asic: /_(ROUTER_INTERFACE|ROUTE_ENTRY|NEXT_HOP|NEXT_HOP_GROUP|NEXT_HOP_GROUP_MEMBER):/, chip: /^L3/, state: /^INTERFACE_TABLE/ },
  { id: "PortChannel", tables: /^PORTCHANNEL(_MEMBER)?$/, reader: "teammgrd", does: "starts teamd for the PortChannel; teamsyncd writes APPL_DB when LACP agrees", appl: /^LAG/, kernel: /^LINK/, orch: "portsorch", asic: /_(LAG|LAG_MEMBER|BRIDGE_PORT|VLAN_MEMBER):/, chip: /^VLAN\|/, state: /^LAG/ },
  { id: "Static route", tables: /^STATIC_ROUTE$/, reader: "frrcfgd, then FRR (staticd, zebra)", does: "FRR puts the route in the kernel, and fpmsyncd writes it to APPL_DB", appl: /^ROUTE_TABLE/, kernel: /^ROUTE/, orch: "routeorch", asic: /_(ROUTE_ENTRY|NEXT_HOP|NEXT_HOP_GROUP|NEXT_HOP_GROUP_MEMBER):/, chip: /^L3/ },
  { id: "Static neighbour", tables: /^NEIGH$/, reader: "nbrmgrd", does: "puts the neighbour in the kernel, and neighsyncd writes it to APPL_DB", appl: /^NEIGH_TABLE/, kernel: /^NEIGHBOUR/, orch: "neighorch", asic: /_(NEIGHBOR_ENTRY|NEXT_HOP|ROUTE_ENTRY):/, chip: /^L3/ },
  { id: "Static MAC", tables: /^FDB$/, reader: "vlanmgrd", does: "writes APPL_DB", appl: /^FDB_TABLE/, orch: "fdborch", asic: /_(FDB_ENTRY|BRIDGE_PORT):/, chip: /^L2 MAC/, state: /^FDB/ },
  { id: "VRF", tables: /^(VRF|MGMT_VRF_CONFIG)$/, reader: "vrfmgrd", does: "creates the kernel VRF and writes APPL_DB", appl: /^VRF_TABLE/, orch: "vrforch", asic: /_VIRTUAL_ROUTER:/, state: /^VRF/ },
  { id: "ACL", tables: /^ACL_(TABLE|RULE)(_TYPE)?$/, reader: "aclorch, inside orchagent", does: "reads CONFIG_DB itself, so there is no APPL_DB step", orch: "aclorch", asic: /_ACL_|_(PORT|LAG|VLAN|SWITCH):/, chip: /^ACL/ },
  { id: "sFlow", tables: /^SFLOW(_SESSION|_COLLECTOR)?$/, reader: "sflowmgrd", does: "writes the sampling rates to APPL_DB, and (re)starts hsflowd, which sends the samples to the collector", appl: /^SFLOW/, orch: "sfloworch", asic: /_(SAMPLEPACKET|PORT):/ },
  { id: "Mirror", tables: /^MIRROR_SESSION$/, reader: "mirrororch, inside orchagent", does: "reads CONFIG_DB itself, so there is no APPL_DB step", orch: "mirrororch", state: /^MIRROR_SESSION/, note: NOT_LISTED },
  { id: "QoS", tables: /^(\w+_TO_\w+_MAP|SCHEDULER|WRED_PROFILE|QUEUE|PORT_QOS_MAP)$/, reader: "qosorch, inside orchagent", does: "reads CONFIG_DB itself, so there is no APPL_DB step", orch: "qosorch", note: NOT_LISTED },
  { id: "Storm control", tables: /^(PORT_STORM_CONTROL|POLICER)$/, reader: "policerorch, inside orchagent", does: "reads CONFIG_DB itself, so there is no APPL_DB step", orch: "policerorch", note: NOT_LISTED },
  { id: "PFC watchdog", tables: /^PFC_WD$/, reader: "pfcwdorch, inside orchagent", does: "reads CONFIG_DB itself, so there is no APPL_DB step", orch: "pfcwdorch", note: "The watchdog lets syncd poll the queue counters. It programs a drop only when it finds a storm." },
  { id: "Counter polling", tables: /^FLEX_COUNTER_TABLE$/, reader: "flexcounterorch, inside orchagent", does: "writes the interval to FLEX_COUNTER_DB, where syncd reads it", note: "Counters are read from the chip by syncd. No chip table changes." },
  { id: "Buffers", tables: /^(BUFFER_\w+|CABLE_LENGTH)$/, reader: "buffermgrd", does: "works out the buffer profiles and writes APPL_DB", appl: /^BUFFER/, orch: "bufferorch", note: NOT_LISTED },
  { id: "CoPP", tables: /^COPP_(TRAP|GROUP)$/, reader: "coppmgrd", does: "writes APPL_DB", appl: /^COPP/, orch: "copporch", note: NOT_LISTED },
  { id: "Spanning tree", tables: /^STP/, reader: "stpmgrd, then stpd", does: "stpd runs the protocol and writes the port states to APPL_DB", appl: /^STP/, orch: "stporch", note: NOT_LISTED },
  { id: "NAT", tables: /^(STATIC_NAPT?|NAT_\w+)$/, reader: "natmgrd", does: "sets the kernel rules and writes APPL_DB", appl: /^NAP?T/, orch: "natorch", note: NOT_LISTED },
  { id: "VXLAN", tables: /^(VXLAN_\w+|VNET\w*|SUPPRESS_VLAN_NEIGH)$/, reader: "vxlanmgrd", does: "creates the kernel tunnel and writes APPL_DB", appl: /^(VXLAN|SUPPRESS)/, orch: "vxlanorch", state: /^VXLAN/, note: NOT_LISTED },
  { id: "MACsec", tables: /^MACSEC_PROFILE$/, reader: "macsecmgrd", does: "starts wpa_supplicant, which agrees on the keys and writes APPL_DB", appl: /^MACSEC/, orch: "macsecorch", asic: /_MACSEC(_\w+)?:/, state: /^MACSEC/ },
  { id: "SRv6", tables: /^SRV6/, reader: "FRR configuration (bgpcfgd or frrcfgd), then zebra", does: "fpmsyncd writes the SIDs and routes to APPL_DB", appl: /^(SRV6|ROUTE_TABLE)/, orch: "srv6orch", asic: /_(MY_SID_ENTRY|SRV6_SIDLIST|TUNNEL|TUNNEL_TERM_TABLE_ENTRY|NEXT_HOP|ROUTE_ENTRY):/ },
  { id: "VRRP", tables: /^VRRP6?(_TRACK)?$/, reader: "vrrpmgrd and FRR's vrrpd", does: "the master puts the virtual address on its interface", appl: /^(VRRP|INTF)/, orch: "vrrporch", note: NOT_LISTED },
  { id: "MC-LAG", tables: /^MCLAG/, reader: "mclagsyncd and iccpd", does: "agree with the peer switch, then write APPL_DB", appl: /^(MCLAG|ISOLATION|LAG)/, orch: "mlagorch and isolationgrouporch", note: NOT_LISTED },
  { id: "Routing protocol", tables: /^(BGP_|OSPFV[23]_|ISIS_|PIM_|IGMP_|RIP|BFD_|ROUTE_MAP|ROUTE_REDISTRIBUTE|PREFIX|COMMUNITY_SET|AS_PATH_SET|IP_SLA|ND_CFG)/, reader: "frrcfgd", does: "turns the rows into FRR commands", appl: /^ROUTE_TABLE/, kernel: /^ROUTE/, asic: /_(ROUTE_ENTRY|NEXT_HOP|NEXT_HOP_GROUP|NEXT_HOP_GROUP_MEMBER):/, chip: /^L3 ROUTE/, note: "The setting itself ends in FRR. Only routes that the protocol learns go on: zebra, fpmsyncd, APPL_DB, routeorch, chip." },
  { id: "Host service", tables: /^(AAA|TACPLUS\w*|RADIUS\w*|LDAP\w*|NTP\w*|SYSLOG\w*|DNS_NAMESERVER|SNMP\w*|LOGGING|BANNER\w*|SSH\w*|PASSW_HARDENING|MGMT_PORT|KDUMP)$/, reader: "hostcfgd (SNMP: the snmp container)", does: "writes the configuration file of the Linux service and restarts it", note: "This is a setting of the switch's own Linux. It never gets to orchagent or the chip." },
  { id: "Management address", tables: /^MGMT_INTERFACE$/, reader: "hostcfgd", does: "restarts the network setup of eth0", kernel: /^(ADDRESS|ROUTE|LINK)/, note: "eth0 is connected to the CPU, so the chip is not involved." },
  { id: "Device settings", tables: /^(DEVICE_METADATA|FEATURE)$/, reader: "hostcfgd, featured and others", does: "apply the host name, features and roles", note: "This does not program the chip by itself." },
  { id: "LLDP", tables: /^LLDP/, reader: "lldpmgrd", does: "configures lldpd in the lldp container", note: "LLDP runs on the CPU. The chip only traps its frames." },
];

export type Via = "klish" | "click" | "linux" | "inspector";
export function viaOf(command: string, klish: boolean): Via {
  if (/\(set in the inspector\)$/.test(command)) return "inspector";
  if (klish || /\(applied from the GUI\)$/.test(command)) return "klish";
  return /^(sudo\s+)?(ip|ifconfig|route|hostname|arp|bridge|sysctl|dhclient)\b/.test(command) ? "linux" : "click";
}
const VIA: Record<Via, { who: string; what: string }> = {
  klish: { who: "KLISH and the management framework", what: "The command becomes a REST call. The transformer turns it into table rows, and CVL checks them against the YANG models." },
  click: { who: "config command (sonic-utilities)", what: "The command checks its arguments and writes the rows itself. The management framework is not used." },
  linux: { who: "Linux shell", what: "A real SONiC switch keeps this in the kernel only, and loses it at a reboot. The simulator stores it like a configured address or route." },
  inspector: { who: "Inspector", what: "Set by hand in the simulator. On a switch you would use the config command or KLISH." },
};

export interface FlowStep {
  id: "cli" | "config" | "daemon" | "appl" | "kernel" | "orch" | "asic" | "syncd" | "chip" | "state";
  who: string;
  what: string;
  changes: DbChange[];
}
export interface Flow {
  name: string;
  steps: FlowStep[];
  note?: string;
}

const SAI_OP = { added: "create", modified: "set", removed: "remove" } as const;
const typeOf = (key: string) => key.split(":")[1]?.replace("SAI_OBJECT_TYPE_", "").toLowerCase() ?? key;

/** The flows of one command: one for each kind of configuration it touched. `other`: changes no path explains, such as a neighbour that went away. */
export function configFlows(effects: readonly DbChange[], via: Via): { flows: Flow[]; other: DbChange[] } {
  const tableOf = (c: DbChange) => c.key.split("|")[0];
  const of = (db: Place, re?: RegExp) => (re ? effects.filter((c) => c.db === db && re.test(c.key)) : []);
  const groups = new Map<Path | string, DbChange[]>();
  for (const c of effects.filter((x) => x.db === "CONFIG_DB")) {
    const k = PATHS.find((p) => p.tables.test(tableOf(c))) ?? tableOf(c);
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const claimed = new Set<DbChange>();
  const flows = [...groups].map(([p, config]): Flow => {
    const steps: FlowStep[] = [
      { id: "cli", ...VIA[via], changes: [] },
      { id: "config", who: "CONFIG_DB", what: "The configuration, kept by `config save` or `write memory`.", changes: config },
    ];
    const add = (id: FlowStep["id"], who: string, what: string, changes: DbChange[] = []) => steps.push({ id, who, what, changes });
    if (typeof p === "string") {
      config.forEach((c) => claimed.add(c));
      return { name: p, steps, note: "The simulator does not describe who reads this table." };
    }
    const direct = p.reader.includes("inside orchagent");
    add("daemon", p.reader, p.does);
    const [kernel, appl, asic, chip, state] = [of("Linux kernel", p.kernel), of("APPL_DB", p.appl), of("ASIC_DB", p.asic), of("Switching chip", p.chip), of("STATE_DB", p.state)];
    for (const c of [...config, ...kernel, ...appl, ...asic, ...chip, ...state]) claimed.add(c);
    if (p.kernel && kernel.length) add("kernel", "Linux kernel", "The network stack of the switch's CPU.", kernel);
    if (p.appl && (p.orch || appl.length)) add("appl", "APPL_DB", appl.length ? "What the programs want the chip to do." : "Nothing changed here yet.", appl);
    if (p.orch && !direct) add("orch", `orchagent (${p.orch})`, "Turns the rows into SAI objects, in the order the chip needs.");
    if (p.asic && (p.orch || asic.length)) add("asic", "ASIC_DB", asic.length ? "SAI objects. This is still a Redis database, not the memory of the chip." : "Nothing changed here yet: something the object needs is missing, such as a link or a neighbour.", asic);
    if (asic.length) {
      const calls = new Map<string, number>();
      for (const c of asic) {
        const k = `${SAI_OP[c.op]} ${typeOf(c.key)}`;
        calls.set(k, (calls.get(k) ?? 0) + 1);
      }
      add("syncd", "syncd", `Calls the SAI library of the chip's vendor: ${[...calls].map(([k, n]) => (n > 1 ? `${k} (${n} times)` : k)).join(", ")}. The vendor's SDK writes the chip over PCIe.`);
      if (p.chip) add("chip", "Switching chip", chip.length ? "The tables packets are looked up in." : "No table of the simulated chip changed.", chip);
    }
    if (state.length) add("state", "STATE_DB", "What was really applied, reported back.", state);
    return { name: p.id, steps, note: p.note };
  });
  return { flows, other: effects.filter((c) => !claimed.has(c)) };
}

/** Every name by which the databases call the object `oid` of this switch, for showing a name next to an object ID. */
export function objectNames(d: Device): Map<string, string> {
  const rows = placeRows(d, "ASIC_DB");
  const out = new Map<string, string>();
  const at = (type: string) => [...rows].filter(([k]) => k.startsWith(`ASIC_STATE:SAI_OBJECT_TYPE_${type}:oid:`)).map(([k, v]) => [k.split(`SAI_OBJECT_TYPE_${type}:`)[1], v] as const);
  for (const [, v] of at("HOSTIF")) out.set(v.SAI_HOSTIF_ATTR_OBJ_ID, v.SAI_HOSTIF_ATTR_NAME);
  for (const [k] of at("LAG")) out.set(k, `PortChannel${parseInt(k.slice(-12), 16) - 1}`);
  for (const [k, v] of at("VLAN")) out.set(k, `Vlan${v.SAI_VLAN_ATTR_VLAN_ID}`);
  for (const [k] of at("SWITCH")) out.set(k, "this switch");
  for (const [k] of at("VIRTUAL_ROUTER")) out.set(k, "virtual router");
  const name = (x?: string) => out.get(x ?? "") ?? x ?? "?";
  for (const [k, v] of at("BRIDGE_PORT")) out.set(k, `bridge port of ${name(v.SAI_BRIDGE_PORT_ATTR_PORT_ID)}`);
  for (const [k, v] of at("ROUTER_INTERFACE")) out.set(k, `router interface ${name(v.SAI_ROUTER_INTERFACE_ATTR_VLAN_ID ?? v.SAI_ROUTER_INTERFACE_ATTR_PORT_ID)}${v.SAI_ROUTER_INTERFACE_ATTR_OUTER_VLAN_ID ? `.${v.SAI_ROUTER_INTERFACE_ATTR_OUTER_VLAN_ID}` : ""}`);
  for (const [k, v] of at("NEXT_HOP")) out.set(k, `next hop ${v.SAI_NEXT_HOP_ATTR_IP}`);
  for (const [k] of at("NEXT_HOP_GROUP")) out.set(k, "ECMP group");
  const acl = [...placeRows(d, "CONFIG_DB").keys()].filter((k) => k.startsWith("ACL_TABLE|")).map((k) => k.slice(10));
  at("ACL_TABLE").forEach(([k], i) => out.set(k, `ACL ${acl[i]}`));
  for (const [k] of at("ACL_TABLE_GROUP")) out.set(k, "ACL group");
  for (const [k, v] of at("SAMPLEPACKET")) out.set(k, `sampler 1:${v.SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE}`);
  out.set("oid:0x1000000000000", "CPU port");
  return out;
}
