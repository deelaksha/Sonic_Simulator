/**
 * Shared types for the SONiC switch-architecture simulator (educational).
 *
 * Everything the UI shows — SONiC databases, the Linux kernel / daemon state
 * and the simulated ASIC hardware tables — is a flat `key → hash` map, exactly
 * like a redis hash table. That lets one diff / snapshot / table renderer serve
 * every layer, and makes CONFIG_DB ↔ ASIC_DB ↔ hardware mismatches visible.
 */

export const SONIC_DBS = ["CONFIG_DB", "APPL_DB", "STATE_DB", "ASIC_DB", "COUNTERS_DB"] as const;
export const HOST_DBS = ["KERNEL", "DAEMON"] as const;
export const HW_TABLES = [
  "HW_PORT",
  "HW_LAG",
  "HW_VLAN",
  "HW_FDB",
  "HW_RIF",
  "HW_ROUTE",
  "HW_NEIGH",
  "HW_ACL",
  "HW_TRAP",
  "HW_SAMPLER",
  "HW_TUNNEL",
  "HW_QOS",
  "HW_MIRROR",
] as const;
export const DB_NAMES = [...SONIC_DBS, ...HOST_DBS, ...HW_TABLES] as const;
export type DbName = (typeof DB_NAMES)[number];

export type Row = Record<string, string>;
export type Flat = Record<string, Row>;
export type Dbs = Record<DbName, Flat>;

/** Colour classes for the animation (spec: control / data / db / cpu / error). */
export type FlowKind = "control" | "data" | "db" | "cpu" | "error";

export interface DbDiff {
  db: DbName;
  key: string;
  op: "add" | "mod" | "del";
  /** value after the step (null = deleted) — lets a remote client replay the change */
  row?: Row | null;
}

export interface PortCounters {
  rxPkts: number;
  txPkts: number;
  rxBytes: number;
  txBytes: number;
  rxDrops: number;
  txDrops: number;
}

export interface Counters {
  ports: Record<string, PortCounters>;
  /** "Ethernet8|5" → queue 5 of Ethernet8 */
  queues: Record<string, { pkts: number; drops: number }>;
  /** CPU (CoPP) queue → packets delivered to the CPU */
  cpu: Record<string, { pkts: number; drops: number }>;
  /** "ACL|RULE_10" → hits */
  acl: Record<string, number>;
  sflowSamples: number;
  sflowDatagrams: number;
  /** per-port packet sequence used by the deterministic 1-in-N sampler */
  sampleSeq: Record<string, number>;
}

export interface Snapshot {
  dbs: Dbs;
  counters: Counters;
}

export interface Step {
  id: number;
  /** Operation this step belongs to (e.g. `cli: vlan 100`, `packet #3`). */
  group: string;
  kind: FlowKind;
  title: string;
  detail: string;
  /** Component path animated in the board / software view. */
  nodes: string[];
  /** Extra components highlighted (e.g. every flooded egress port). */
  extra?: string[];
  /** Stage path animated in the ASIC-internals view. */
  asic?: string[];
  /** API call / command / redis op performed at this step. */
  code?: string;
  diffs: DbDiff[];
  /** Full state after the step (absent when the journal runs without snapshots, e.g. on the server). */
  snapshot?: Snapshot;
  /** Counters after the step, present only when they changed. */
  counters?: Counters;
  /** Correlates every step / capture / log line of one packet or one command. */
  traceId?: string;
  packetId?: string;
  /** The injected fault that fired here (debug mode). */
  fault?: FaultId;
}

/** Header fields of a frame as seen at one observation point. */
export interface FrameInfo {
  srcMac: string;
  dstMac: string;
  /** 802.1Q tag on the wire at this point */
  vlan?: number;
  ethertype: "IPv4" | "IPv6" | "ARP" | "LLDP" | "Ethernet";
  srcIp?: string;
  dstIp?: string;
  ttl?: number;
  dscp?: number;
  proto?: "icmp" | "icmp6" | "tcp" | "udp" | "ospf";
  l4Dst?: number;
  len: number;
  /** protocol line, e.g. "ICMP echo request" / "ARP, Request who-has 10.0.0.1 tell 10.0.0.2" */
  info: string;
  vxlan?: { srcIp: string; dstIp: string; vni: number; inner: string };
}

export type ObsPoint = "cpu" | "ingress" | "egress" | "span";

/** One packet (× count) seen at one point: CPU netdev, ASIC ingress/egress, or a SPAN copy. */
export interface Observation {
  seq: number;
  ts: number;
  packetId: string;
  traceId: string;
  point: ObsPoint;
  dir: "rx" | "tx";
  /** netdev (Ethernet8, Vlan10, eth0) or front-panel port */
  iface: string;
  /** VLAN the packet was classified into (for -i VlanN) */
  vid?: number;
  count: number;
  frame: FrameInfo;
}

export type FaultId =
  | "cli_validation"
  | "bad_transformer"
  | "missing_configdb"
  | "swss_failure"
  | "db_mismatch"
  | "sai_failure"
  | "vlan_member_mismatch"
  | "incorrect_fdb"
  | "cpu_trap_failure"
  | "sflow_failure";

export type Protocol =
  | "icmp"
  | "tcp"
  | "udp"
  | "arp-request"
  | "arp-reply"
  | "lldp"
  | "bgp"
  | "ospf"
  | "icmpv6"
  | "ipv6-ns"
  | "vxlan"
  | "l2";

export interface PacketSpec {
  inPort: string;
  srcMac: string;
  dstMac: string;
  vlan: number;
  tagged: boolean;
  srcIp: string;
  dstIp: string;
  protocol: Protocol;
  size: number;
  count: number;
  /** offered rate in Gbit/s */
  rateGbps: number;
  dscp: number;
  ttl: number;
  l4Dst: number;
  /** bgp: prefix advertised in the UPDATE */
  bgpPrefix: string;
  /** vxlan: inner frame */
  vni: number;
  innerSrcMac: string;
  innerDstMac: string;
}

export type ViewMode = "combined" | "hardware" | "software" | "asic" | "exploded";
