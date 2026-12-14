/**
 * Simulation events (spec §35, §36). Every meaningful decision the engine makes
 * emits one of these. The timeline, packet animation, inspector, and tcpdump are
 * all views over this single event stream.
 */
import { Frame } from "../models/packet";

export type SimEventType =
  // L1/L2 frame lifecycle
  | "FRAME_CREATED"
  | "FRAME_SENT"
  | "FRAME_RECEIVED"
  | "FRAME_FORWARDED"
  | "FRAME_FLOODED"
  | "FRAME_DROPPED"
  // L2 switching
  | "MAC_LEARNED"
  // ACL stage of the chip, and the chip handing a packet to the CPU
  | "ACL_MATCH"
  | "CPU_TRAP"
  // MACsec, at the port's MAC
  | "MACSEC_PROTECT"
  | "MACSEC_VALIDATE"
  // ARP
  | "ARP_REQUEST"
  | "ARP_REPLY"
  | "ARP_RESOLVED"
  // L3
  | "IP_PACKET_CREATED"
  | "ROUTE_LOOKUP"
  | "ROUTE_MATCH"
  | "TTL_DECREMENT"
  | "IP_FRAGMENTED"
  | "IP_REASSEMBLED"
  // ICMP
  | "ICMP_ECHO_REQUEST"
  | "ICMP_ECHO_REPLY"
  | "ICMP_TIME_EXCEEDED"
  | "ICMP_UNREACHABLE"
  // IPv6 / NDP / ICMPv6 (spec §40)
  | "NDP_SOLICITATION"
  | "NDP_ADVERTISEMENT"
  | "NDP_RESOLVED"
  | "ICMP6_ECHO_REQUEST"
  | "ICMP6_ECHO_REPLY"
  // OSPF (spec §24)
  | "OSPF_HELLO"
  | "OSPF_NEIGHBOR"
  | "OSPF_ROUTE"
  // IS-IS
  | "ISIS_NEIGHBOR"
  | "ISIS_ROUTE"
  // BGP (spec §25)
  | "BGP_OPEN"
  | "BGP_ESTABLISHED"
  | "BGP_UPDATE"
  | "BGP_ROUTE"
  // L4/L7 (UDP apps)
  | "UDP_DATAGRAM"
  | "NTP_REQUEST"
  | "NTP_RESPONSE"
  | "DHCP_DISCOVER"
  | "DHCP_OFFER"
  | "DHCP_REQUEST"
  | "DHCP_ACK"
  | "DHCP_NAK"
  | "DHCP_RELEASE"
  | "DHCP_RELAY"
  | "DNS_QUERY"
  | "DNS_RESPONSE"
  | "VRRP_MASTER"
  | "VRRP_FAILOVER"
  // STP (Spanning Tree Protocol)
  | "STP_BPDU_SENT"
  | "STP_BPDU_RECEIVED"
  | "STP_PORT_STATE"
  // HTTP / curl
  | "HTTP_REQUEST"
  | "HTTP_RESPONSE"
  // command-level summary
  | "SFLOW_SAMPLE"
  | "SFLOW_DATAGRAM"
  | "TCP_SEGMENT"
  | "PING_RESULT";

export interface LinkTraversal {
  fromDeviceId: string;
  fromInterfaceId: string;
  toDeviceId: string;
  toInterfaceId: string;
}

// ---------------------------------------------------------------------------
// Structured per-event detail. Snapshots of the device's own tables + the
// lookup result AT THE MOMENT of the event, computed by the engine so the
// inspector renders real MAC/route/ARP lookups and never recomputes anything
// in the UI (spec: "the simulation engine should calculate; the UI displays").
// These are immutable plain snapshots — safe against later state mutation.
// ---------------------------------------------------------------------------

export interface MacTableRow {
  mac: string;
  port: string;
  vlan: number;
  isNew?: boolean; // just-learned / just-moved row (for highlight)
}

export interface RouteTableRow {
  destination: string;
  prefix: number;
  nextHop: string | null;
  iface: string;
  type: string;
  contains?: boolean; // this route's prefix contains the destination IP
  matched?: boolean; // the winning (longest-prefix) route
}

export interface ArpTableRow {
  ip: string;
  mac: string;
  iface: string;
  state: string;
  matched?: boolean; // the entry being looked up
}

export interface MacLearnDetail {
  kind: "mac-learn";
  ingressInterface: string;
  sourceMac: string;
  vlan: number;
  moved: boolean;
  macTable: MacTableRow[];
}

export interface MacLookupDetail {
  kind: "mac-lookup";
  ingressInterface: string;
  sourceMac: string;
  destinationMac: string;
  vlan: number;
  result: "found" | "unknown-unicast" | "broadcast" | "multicast";
  action: "forward" | "flood";
  outputInterfaces: string[];
  macTable: MacTableRow[];
}

export interface RouteLookupDetail {
  kind: "route-lookup";
  destinationIp: string;
  result: "matched" | "no-route";
  outputInterface?: string;
  nextHop?: string | null;
  routingTable: RouteTableRow[];
}

export interface ArpLookupDetail {
  kind: "arp-lookup";
  targetIp: string;
  result: "miss" | "resolved";
  resolvedMac?: string;
  arpTable: ArpTableRow[];
}

/** One ACL table looked up for a frame, and the entry that matched. */
export interface AclLookupDetail {
  kind: "acl-lookup";
  stage: "ingress" | "egress";
  table: string;
  /** CONFIG_DB rule key, e.g. "RULE_10", or DEFAULT_DROP_ANY. */
  rule: string;
  action: "permit" | "deny";
}

/** The hostif trap that sent a frame to the CPU, after the CoPP policer let it through. */
export interface CpuTrapDetail {
  kind: "cpu-trap";
  trapId: string;
  group: string;
  queue: number;
}

export type SimEventDetail =
  | AclLookupDetail
  | CpuTrapDetail
  | MacLearnDetail
  | MacLookupDetail
  | RouteLookupDetail
  | ArpLookupDetail;

export interface SimEvent {
  id: string;
  seq: number; // strictly increasing order of occurrence
  timeMs: number; // simulated clock timestamp
  type: SimEventType;
  deviceId: string;
  deviceName: string;
  interfaceId?: string;
  interfaceName?: string;
  message: string; // human-readable timeline line
  osiLayers: number[]; // OSI layers involved (spec §31)
  frame?: Frame; // immutable snapshot at this moment
  clear?: Frame; // FRAME_SENT of a MACsec-protected frame: what it carries (for tracing; not visible on the cable)
  link?: LinkTraversal; // set on FRAME_SENT for animation
  detail?: SimEventDetail; // structured lookup/table snapshot for the inspector
}

/** Fields a caller provides; the log fills in id/seq/timeMs. */
export type EmitInput = Omit<SimEvent, "id" | "seq" | "timeMs">;
