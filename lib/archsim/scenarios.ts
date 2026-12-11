/**
 * Scenarios are DATA: CLI lines and packets fed to the same engine the terminal
 * and the packet generator use (q = run silently as setup). Nothing here is a
 * hard-coded animation.
 */
import type { PacketSpec } from "./types";
import { ROUTER_MAC } from "./state";

export type Op = { c: string; q?: boolean } | { p: Partial<PacketSpec>; q?: boolean } | { window: true };

export interface Scenario {
  id: string;
  n: number;
  title: string;
  category: "Platform" | "L2" | "L3" | "Control plane" | "Services" | "Overlay & HA";
  summary: string;
  learn: string[];
  ops: Op[];
}

export const defaultPacket: PacketSpec = {
  inPort: "Ethernet0",
  srcMac: "00:00:00:00:00:0a",
  dstMac: "00:00:00:00:00:0b",
  vlan: 10,
  tagged: false,
  srcIp: "192.168.10.10",
  dstIp: "192.168.10.20",
  protocol: "icmp",
  size: 128,
  count: 1,
  rateGbps: 1,
  dscp: 0,
  ttl: 64,
  l4Dst: 80,
  bgpPrefix: "172.16.0.0/16",
  vni: 10010,
  innerSrcMac: "00:00:00:00:00:bb",
  innerDstMac: "00:00:00:00:00:0a",
};

/** Hosts used across scenarios. */
const A = { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", srcIp: "192.168.10.10" };
const B = { inPort: "Ethernet4", srcMac: "00:00:00:00:00:0b", srcIp: "192.168.10.20" };
const C = { inPort: "Ethernet8", srcMac: "00:00:00:00:00:0c", srcIp: "192.168.10.30" };
const D = { inPort: "Ethernet8", srcMac: "00:00:00:00:20:20", srcIp: "192.168.20.20" };

const q = (...lines: string[]): Op[] => lines.map((c) => ({ c, q: true }));
const c = (...lines: string[]): Op[] => lines.map((x) => ({ c: x }));

const L2_BASE = q("configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport access Vlan 10", "exit", "interface Ethernet8", "switchport access Vlan 10", "end");
const L3_BASE = q(
  "configure terminal",
  "vlan 10",
  "exit",
  "vlan 20",
  "exit",
  "interface Ethernet0",
  "switchport access Vlan 10",
  "exit",
  "interface Ethernet8",
  "switchport access Vlan 20",
  "exit",
  "interface Vlan 10",
  "ip address 192.168.10.1/24",
  "exit",
  "interface Vlan 20",
  "ip address 192.168.20.1/24",
  "ipv6 address 2001:db8:20::1/64",
  "end",
);
/** hosts announce themselves: their ARP replies resolve neighbours (and teach the FDB) */
const RESOLVE_A: Op = { p: { ...A, protocol: "arp-reply", dstMac: ROUTER_MAC, dstIp: "192.168.10.1" }, q: true };
const RESOLVE_D: Op = { p: { ...D, protocol: "arp-reply", dstMac: ROUTER_MAC, dstIp: "192.168.20.1" }, q: true };
const UNDERLAY = [
  ...q("configure terminal", "interface Ethernet12", "ip address 10.0.0.1/30", "end"),
  { p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", srcIp: "10.0.0.2", dstIp: "10.0.0.1", dstMac: ROUTER_MAC, protocol: "arp-reply" }, q: true } as Op,
];

export const SCENARIOS: Scenario[] = [
  {
    id: "boot",
    n: 1,
    title: "Switch power-on and SONiC boot",
    category: "Platform",
    summary: "From AC power through BIOS, GRUB, kernel, drivers, containers, ASIC init and link-up.",
    learn: ["The BMC and CPLD act before the CPU runs anything.", "The ASIC is found by PCIe enumeration and initialised by syncd → SAI → SDK.", "Ports exist in CONFIG_DB, APPL_DB, ASIC_DB, hardware AND as Linux netdevs."],
    ops: [],
  },
  {
    id: "onie",
    n: 2,
    title: "ONIE installation and NOS recovery",
    category: "Platform",
    summary: "Bare-metal provisioning: ONIE discovery, download, install, and recovery paths.",
    learn: ["ONIE is a tiny Linux on its own partition, independent of the NOS.", "The installer is found via DHCP option 114 or a file-name waterfall.", "Rescue mode, alternate images and the BMC console are the recovery tools."],
    ops: [],
  },
  {
    id: "vlan-crud",
    n: 3,
    title: "VLAN creation and deletion",
    category: "L2",
    summary: "One `vlan 100` command traced through every layer, then removed — plus a rejected out-of-range VLAN.",
    learn: ["KLISH → REST → transformer → CVL → CONFIG_DB is synchronous; the CLI returns here.", "vlanmgrd → APPL_DB → orchagent → ASIC_DB → syncd → SAI → SDK is asynchronous.", "`vlan 4095` never leaves KLISH: the parser type-checks <1-4094>."],
    ops: c("configure terminal", "vlan 100", "exit", "vlan 4095", "no vlan 100", "end", "show vlan brief"),
  },
  {
    id: "access-trunk",
    n: 4,
    title: "Access and trunk VLAN configuration",
    category: "L2",
    summary: "Access port (untagged, PVID) vs trunk port (tagged), and a CVL rejection for a missing VLAN.",
    learn: ["Access = untagged member + PORT_VLAN_ID; trunk = tagged member.", "Each membership creates a BRIDGE_PORT and a VLAN_MEMBER SAI object.", "CVL rejects a VLAN_MEMBER whose VLAN does not exist (leafref)."],
    ops: [
      ...c("configure terminal", "vlan 10", "exit", "vlan 20", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport trunk allowed Vlan 10,20", "exit", "interface Ethernet8", "switchport access Vlan 30", "end"),
      { c: "show vlan brief" },
    ],
  },
  {
    id: "tagging",
    n: 5,
    title: "VLAN tagging and untagging",
    category: "L2",
    summary: "Egress tag rewrite: a tag is added toward the trunk, stripped toward the access port; a wrong-VLAN tag is filtered.",
    learn: ["Tagging decisions happen at egress, per member, in the rewrite stage.", "The ingress VLAN filter drops tags the port is not a member of.", "PVID classifies untagged frames on access ports."],
    ops: [
      ...q("configure terminal", "vlan 10", "exit", "vlan 20", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport trunk allowed Vlan 10,20", "exit", "interface Ethernet8", "switchport access Vlan 20", "end"),
      { p: { ...B, tagged: true, vlan: 10, dstMac: "00:00:00:00:00:0a", srcIp: "192.168.10.20", dstIp: "192.168.10.10" } },
      { p: { ...A, dstMac: "00:00:00:00:00:0b" } },
      { p: { ...A, tagged: true, vlan: 20, dstMac: "00:00:00:00:00:0b" } },
    ],
  },
  {
    id: "l2-unicast",
    n: 6,
    title: "L2 known and unknown unicast forwarding",
    category: "L2",
    summary: "FDB miss → flood; reply teaches the FDB; next packet is known unicast to a single port.",
    learn: ["Learning is done by the ASIC at line rate, then reported to syncd/orchagent.", "Unknown unicast (DLF) is flooded to every other VLAN member.", "`show mac address-table` reads ASIC_DB (like fdbshow)."],
    ops: [...L2_BASE, { p: { ...A, dstMac: "00:00:00:00:00:0b" } }, { p: { ...B, dstMac: "00:00:00:00:00:0a", dstIp: "192.168.10.10" } }, { p: { ...A, dstMac: "00:00:00:00:00:0b" } }, { c: "show mac address-table" }],
  },
  {
    id: "broadcast",
    n: 7,
    title: "Broadcast flooding and MAC learning",
    category: "L2",
    summary: "Broadcasts flood the VLAN; each sender is learned; a host moving ports triggers a MAC move.",
    learn: ["Broadcast is always flooded (never looked up).", "Every frame's source MAC is learned or refreshed.", "A MAC seen on a new port is moved (station move)."],
    ops: [
      ...L2_BASE,
      { p: { ...A, protocol: "arp-request", dstMac: "ff:ff:ff:ff:ff:ff", dstIp: "192.168.10.20" } },
      { p: { ...B, protocol: "arp-reply", dstMac: "00:00:00:00:00:0a", dstIp: "192.168.10.10" } },
      { p: { ...C, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" } },
      { p: { ...A, inPort: "Ethernet8", protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" } },
      { c: "show mac address-table" },
    ],
  },
  {
    id: "l3-routing",
    n: 8,
    title: "L3 routing and next-hop lookup",
    category: "L3",
    summary: "Inter-VLAN routing through SVIs, a static route resolved via a next hop, an LPM miss and a TTL trap.",
    learn: ["DMAC = router MAC on an SVI sends the packet to the L3 engine.", "LPM picks the route; the host table supplies the next hop's MAC.", "The router rewrites MACs and decrements TTL — all in hardware."],
    ops: [
      ...L3_BASE,
      RESOLVE_A,
      RESOLVE_D,
      ...c("configure terminal", "ip route 10.1.0.0/16 192.168.20.20", "end"),
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "10.1.2.3" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "172.31.0.1" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20", ttl: 1 } },
      { c: "show ip route" },
    ],
  },
  {
    id: "arp-nd",
    n: 9,
    title: "ARP and IPv6 neighbour discovery",
    category: "L3",
    summary: "Neighbour miss punts to the CPU; the kernel ARPs; the reply flows kernel → neighsyncd → orchagent → ASIC; then traffic stays in hardware.",
    learn: ["Neighbour resolution is done by the Linux kernel, not the ASIC.", "neighsyncd mirrors kernel neighbours into APPL_DB NEIGH_TABLE.", "ARP and ND are COPIED (still flooded) — not trapped."],
    ops: [
      ...L3_BASE,
      RESOLVE_A,
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20" } },
      { p: { ...D, protocol: "arp-reply", dstMac: ROUTER_MAC, dstIp: "192.168.20.1" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20" } },
      { p: { ...D, srcMac: "00:00:00:00:20:21", protocol: "ipv6-ns", dstMac: "33:33:ff:00:00:01", srcIp: "2001:db8:20::21", dstIp: "2001:db8:20::1" } },
      { c: "show ip arp" },
      { c: "show ipv6 neighbors" },
    ],
  },
  {
    id: "lldp",
    n: 10,
    title: "LLDP packet processing",
    category: "Control plane",
    summary: "An LLDPDU is trapped (never bridged), reaches lldpd through the KNET netdev, and lands in APPL_DB.",
    learn: ["01:80:C2:00:00:0E is link-local: a bridge must never forward it.", "The CoPP trap delivers it to CPU queue 4.", "Ports without a transceiver never receive anything."],
    ops: [{ p: { inPort: "Ethernet0", srcMac: "00:1c:73:aa:bb:01", protocol: "lldp" } }, { p: { inPort: "Ethernet64", srcMac: "00:1c:73:aa:bb:02", protocol: "lldp" } }, { c: "show lldp table" }],
  },
  {
    id: "bgp-ospf",
    n: 11,
    title: "BGP and OSPF control-plane processing",
    category: "Control plane",
    summary: "BGP UPDATE trapped to bgpd → zebra → fpmsyncd → APPL_DB → RouteOrch → ASIC; data then follows the new route. OSPF hello reaches ospfd.",
    learn: ["Routing protocols run on the CPU; only their RESULT (routes) is pushed to the ASIC.", "fpmsyncd is the bridge from FRR into SONiC's DBs.", "Packets from an unconfigured peer are refused by bgpd."],
    ops: [
      ...q("configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Vlan 10", "ip address 192.168.10.1/24", "end"),
      RESOLVE_A,
      ...UNDERLAY,
      ...c("configure terminal", "router bgp 65001", "router-id 1.1.1.1", "neighbor 10.0.0.2 remote-as 65002", "end"),
      { p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", dstMac: ROUTER_MAC, srcIp: "10.0.0.2", dstIp: "10.0.0.1", protocol: "bgp", bgpPrefix: "172.16.0.0/16", dscp: 48 } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "172.16.5.5" } },
      { p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:09", dstMac: ROUTER_MAC, srcIp: "10.0.0.9", dstIp: "10.0.0.1", protocol: "bgp", bgpPrefix: "198.51.100.0/24" } },
      ...c("configure terminal", "router ospf", "network 10.0.0.0/30 area 0", "end"),
      { p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", dstMac: "01:00:5e:00:00:05", srcIp: "10.0.0.2", dstIp: "224.0.0.5", protocol: "ospf", dscp: 48, ttl: 1 } },
      { c: "show ip bgp summary" },
      { c: "show ip route" },
    ],
  },
  {
    id: "acl",
    n: 12,
    title: "ACL permit and drop",
    category: "Services",
    summary: "An ingress ACL denies Telnet to a server while permitting other traffic; hits are counted in the TCAM.",
    learn: ["AclOrch reads ACL tables straight from CONFIG_DB (no *mgrd).", "Rules become TCAM key/mask entries with priority + action + counter.", "Binding to a non-existent ACL is rejected by CVL."],
    ops: [
      ...L3_BASE,
      RESOLVE_A,
      RESOLVE_D,
      ...c("configure terminal", "ip access-list BLOCK-TELNET", "seq 10 deny tcp any host 192.168.20.20 eq 23", "seq 20 permit ip any any", "exit", "interface Ethernet0", "ip access-group NOPE in", "ip access-group BLOCK-TELNET in", "end"),
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20", protocol: "tcp", l4Dst: 23 } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.20", protocol: "tcp", l4Dst: 80 } },
      { c: "show ip access-lists" },
    ],
  },
  {
    id: "qos",
    n: 13,
    title: "QoS, queues and scheduling",
    category: "Services",
    summary: "Two flows converge on a 10G port: EF (DSCP 46, strict queue 5) is protected, best-effort (queue 0) is tail-dropped.",
    learn: ["DSCP → TC → queue maps choose the queue at ingress.", "Congestion happens at EGRESS, in the MMU / traffic manager.", "Strict priority serves queue 5 first; DWRR shares what remains."],
    ops: [
      ...L2_BASE,
      { p: { ...B, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" }, q: true },
      { p: { ...C, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" }, q: true },
      ...c("configure terminal", "interface Ethernet8", "speed 10000", "end"),
      { window: true },
      { p: { ...A, dstMac: "00:00:00:00:00:0c", dstIp: "192.168.10.30", protocol: "udp", l4Dst: 5004, dscp: 46, count: 10000, rateGbps: 6, size: 512 } },
      { p: { ...B, dstMac: "00:00:00:00:00:0c", dstIp: "192.168.10.30", protocol: "tcp", l4Dst: 445, dscp: 0, count: 10000, rateGbps: 8, size: 1500 } },
      { c: "show queue counters Ethernet8" },
    ],
  },
  {
    id: "sflow",
    n: 14,
    title: "sFlow packet sampling and collector export",
    category: "Services",
    summary: "1-in-256 sampling on Ethernet0: 1,024 packets produce 4 samples, exported by hsflowd to the collector.",
    learn: ["SflowOrch shares one SAMPLEPACKET object per distinct rate.", "Sampled copies take the CPU path; the originals stay in hardware.", "Sampling is how you see hardware-forwarded traffic without the CPU."],
    ops: [
      ...L2_BASE,
      { p: { ...B, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" }, q: true },
      ...c("configure terminal", "sflow collector 10.10.10.100", "interface Ethernet0", "sflow sampling-rate 256", "exit", "sflow enable", "end"),
      { p: { ...A, dstMac: "00:00:00:00:00:0b", count: 1024, protocol: "udp", l4Dst: 9000 } },
      { c: "show sflow" },
    ],
  },
  {
    id: "vxlan",
    n: 15,
    title: "VXLAN encapsulation and decapsulation",
    category: "Overlay & HA",
    summary: "A packet from remote VTEP 2.2.2.2 is decapsulated into VLAN 10; the reply is encapsulated and routed over the underlay.",
    learn: ["VNI ↔ VLAN maps live in the ASIC's tunnel tables.", "Decap happens before VLAN classification; encap after the FDB points at a VTEP.", "SONiC normally learns remote MACs via EVPN (fdbsyncd); this demo uses data-plane learning for brevity."],
    ops: [
      ...q("configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "end"),
      { p: { ...A, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" }, q: true },
      ...UNDERLAY,
      ...q("configure terminal", "ip route 2.2.2.2/32 10.0.0.2", "end"),
      ...c("configure terminal", "interface vxlan vtep1", "source-ip 1.1.1.1", "map vni 10010 vlan 10", "end"),
      { p: { inPort: "Ethernet12", srcMac: "00:00:00:00:0e:02", dstMac: ROUTER_MAC, srcIp: "2.2.2.2", dstIp: "1.1.1.1", protocol: "vxlan", vni: 10010, innerSrcMac: "00:00:00:00:00:bb", innerDstMac: "00:00:00:00:00:0a" } },
      { p: { ...A, dstMac: "00:00:00:00:00:bb" } },
      { c: "show vxlan tunnel" },
    ],
  },
  {
    id: "mclag",
    n: 16,
    title: "MC-LAG forwarding and failover",
    category: "Overlay & HA",
    summary: "Dual-homed host on PortChannel10; its member link fails and iccpd re-points the host's MAC to the peer-link.",
    learn: ["teamd/LACP owns LAG membership; orchagent mirrors it into SAI LAG_MEMBERs.", "The peer-link is isolated from MC-LAG members while both sides are up.", "On failure iccpd moves MACs to the peer-link so traffic detours via the peer."],
    ops: [
      ...q(
        "configure terminal",
        "vlan 10",
        "exit",
        "interface Ethernet0",
        "switchport access Vlan 10",
        "exit",
        "mclag domain 1",
        "source-ip 10.10.10.1",
        "peer-ip 10.10.10.2",
        "peer-link Ethernet120",
        "exit",
        "interface Ethernet120",
        "switchport trunk allowed Vlan 10",
        "exit",
        "interface PortChannel 10",
        "exit",
        "interface Ethernet8",
        "channel-group 10",
        "exit",
        "interface PortChannel 10",
        "switchport access Vlan 10",
        "mclag 1",
        "end",
      ),
      { c: "show mclag brief" },
      { p: { ...A, protocol: "l2", dstMac: "ff:ff:ff:ff:ff:ff" } },
      { p: { inPort: "Ethernet8", srcMac: "00:00:00:00:00:cc", dstMac: "00:00:00:00:00:0a", srcIp: "192.168.10.50", dstIp: "192.168.10.10" } },
      { p: { ...A, dstMac: "00:00:00:00:00:cc", dstIp: "192.168.10.50" } },
      ...c("configure terminal", "interface Ethernet8", "shutdown", "end"),
      { p: { ...A, dstMac: "00:00:00:00:00:cc", dstIp: "192.168.10.50" } },
      { c: "show mclag brief" },
    ],
  },
  {
    id: "cpu-trap",
    n: 17,
    title: "CPU trap, copy and punt operations",
    category: "Control plane",
    summary: "Trap (LLDP, ping to the switch), copy (ARP request), punt (neighbour miss, TTL expiry) — and what tcpdump can see.",
    learn: ["TRAP: CPU only, not forwarded. COPY: forwarded AND sent to the CPU. PUNT: the hardware can't finish, so the CPU helps.", "CoPP queues and policers protect the CPU.", "`tcpdump -i Ethernet0` only shows these CPU-path packets."],
    ops: [
      ...L3_BASE,
      { p: { inPort: "Ethernet0", srcMac: "00:1c:73:aa:bb:01", protocol: "lldp" } },
      { p: { ...A, protocol: "arp-request", dstMac: "ff:ff:ff:ff:ff:ff", dstIp: "192.168.10.1" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.10.1", protocol: "icmp" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.99" } },
      { p: { ...A, dstMac: ROUTER_MAC, dstIp: "192.168.20.99", ttl: 1 } },
      { c: "show queue counters CPU" },
      { c: "tcpdump -i Ethernet0" },
    ],
  },
];
