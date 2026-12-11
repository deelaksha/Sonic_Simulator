/**
 * The site map: every workspace page of a session, grouped as in the sidebar.
 * The sidebar, breadcrumbs, page titles, split-view picker and global search all
 * read this one list, so a tool lives in exactly one place.
 */
export interface NavPage {
  slug: string;
  title: string;
  icon: string;
  summary: string;
  keywords?: string;
}

export interface NavSection {
  id: string;
  title: string;
  pages: NavPage[];
}

export const NAV: NavSection[] = [
  {
    id: "workspace",
    title: "Workspace",
    pages: [
      { slug: "sessions", title: "Session Manager", icon: "▤", summary: "Create, join, rename, duplicate, snapshot, export, import, reset or delete sessions.", keywords: "session id join resume export import snapshot reset delete expire" },
      { slug: "overview", title: "Switch Overview", icon: "◉", summary: "Health, ports, tables, traffic and faults of this session's switch at a glance.", keywords: "dashboard status summary" },
    ],
  },
  {
    id: "hardware",
    title: "Hardware",
    pages: [
      { slug: "physical", title: "Physical Switch", icon: "▦", summary: "Exploded chassis: lid, heatsink, CPU module, mainboard, PSUs and fans.", keywords: "3d exploded chassis psu fan" },
      { slug: "motherboard", title: "Motherboard", icon: "▩", summary: "Top-down board: CPU module, BMC, CPLD, ASIC, SerDes, PHYs, cages — with live packet flow.", keywords: "board pcb serdes phy pcie bmc cpld" },
      { slug: "cpu", title: "CPU Architecture", icon: "◫", summary: "The control-plane computer: CPU, RAM, SSD/boot chain, BMC and what runs on it.", keywords: "cpu ram ssd bios grub onie bmc" },
      { slug: "asic", title: "ASIC Architecture", icon: "◈", summary: "Inside the forwarding pipeline: parser, VLAN, FDB, LPM, TCAM, MMU, queues, rewrite.", keywords: "pipeline tcam mmu fdb lpm tcpdump" },
      { slug: "ports", title: "Ports & Transceivers", icon: "▥", summary: "Front-panel ports: admin/oper state, speed, optics, VLANs and counters.", keywords: "qsfp transceiver optic link ethernet interface status" },
    ],
  },
  {
    id: "software",
    title: "SONiC Software",
    pages: [
      { slug: "software", title: "Software Architecture", icon: "☰", summary: "The SONiC stack on the CPU: management framework, redis, SWSS, syncd, SAI, kernel.", keywords: "klish translib cvl orchagent syncd sai sdk" },
      { slug: "terminal", title: "CLI Terminal", icon: "❯", summary: "The session's shared KLISH console (simulated).", keywords: "cli klish console configure show" },
      { slug: "containers", title: "Docker Containers", icon: "⧉", summary: "Which daemons run in which container, and their live state.", keywords: "docker swss syncd bgp lldp pmon teamd" },
      { slug: "databases", title: "Redis Databases", icon: "⛁", summary: "CONFIG_DB, APPL_DB, STATE_DB, ASIC_DB, COUNTERS_DB, kernel and FRR state.", keywords: "redis config_db appl_db asic_db state_db counters_db" },
    ],
  },
  {
    id: "traffic",
    title: "Traffic & Networking",
    pages: [
      { slug: "topology", title: "Network Topology", icon: "⌘", summary: "The switch and the hosts/neighbours it has learned on each port.", keywords: "topology neighbours hosts lldp fdb" },
      { slug: "traffic", title: "Traffic Generator", icon: "⇶", summary: "Single packets (step-by-step trace) and continuous streams (aggregated).", keywords: "packet generator stream rate pps send" },
      { slug: "capture", title: "Packet Capture", icon: "◎", summary: "tcpdump on CPU netdevs, plus simulated ASIC ingress/egress observers and SPAN.", keywords: "tcpdump capture span mirror sniff pcap" },
      { slug: "packet-flow", title: "Packet Flow", icon: "⤳", summary: "Follow one packet or command step by step across hardware and software.", keywords: "trace step player animation packet id" },
      { slug: "counters", title: "Interface Counters", icon: "#", summary: "RX/TX/drop counters per port, queues, CPU queues, ACL hits, sFlow.", keywords: "counters statistics drops queue" },
    ],
  },
  {
    id: "features",
    title: "Configuration & Features",
    pages: [
      { slug: "vlan", title: "VLAN", icon: "V", summary: "VLANs, access and trunk membership.", keywords: "vlan access trunk tag" },
      { slug: "l2", title: "L2 Switching", icon: "2", summary: "MAC learning, FDB, flooding.", keywords: "fdb mac learning flood bridge" },
      { slug: "l3", title: "L3 Routing", icon: "3", summary: "Router interfaces, routes, neighbours, next hops.", keywords: "route ip arp neighbor svi bgp ospf static" },
      { slug: "acl", title: "ACL", icon: "A", summary: "ACL tables, rules, TCAM entries and hit counts.", keywords: "acl access-list tcam deny permit" },
      { slug: "qos", title: "QoS", icon: "Q", summary: "DSCP → TC → queue, schedulers, congestion drops.", keywords: "qos queue dscp scheduler congestion" },
      { slug: "sflow", title: "sFlow", icon: "S", summary: "Sampling rates, collectors and exported samples.", keywords: "sflow sampling collector hsflowd" },
      { slug: "lldp", title: "LLDP", icon: "L", summary: "Neighbours learned from trapped LLDPDUs.", keywords: "lldp neighbor discovery" },
      { slug: "vxlan", title: "VXLAN", icon: "X", summary: "VTEP, VNI ↔ VLAN maps, remote VTEPs.", keywords: "vxlan vtep vni overlay evpn" },
      { slug: "mclag", title: "MC-LAG", icon: "M", summary: "PortChannels, MC-LAG domain, peer-link and failover.", keywords: "mclag lag portchannel lacp iccp failover" },
    ],
  },
  {
    id: "diagnostics",
    title: "Diagnostics",
    pages: [
      { slug: "timeline", title: "Event Timeline", icon: "⏱", summary: "Every structured event of the session, filterable.", keywords: "events timeline history" },
      { slug: "logs", title: "System Logs", icon: "≣", summary: "syslog-style view of daemons, SAI calls, drops and faults.", keywords: "syslog logs journal" },
      { slug: "hardware-tables", title: "Hardware Tables", icon: "⊞", summary: "The simulated silicon's tables — what forwarding actually uses.", keywords: "asic tables hw fdb vlan route tcam bcmcmd" },
      { slug: "failures", title: "Failure Simulation", icon: "⚠", summary: "Inject controlled failures and reproduce them.", keywords: "fault inject bug failure debug" },
      { slug: "rca", title: "Root Cause Analysis", icon: "⚑", summary: "Automatic cross-layer consistency check: CONFIG_DB → APPL_DB → ASIC_DB → hardware.", keywords: "root cause mismatch consistency diagnose" },
    ],
  },
  {
    id: "learning",
    title: "Learning",
    pages: [
      { slug: "demos", title: "Guided Demonstrations", icon: "▶", summary: "17 guided scenarios from power-on to MC-LAG failover.", keywords: "scenario demo tutorial lesson" },
      { slug: "docs", title: "Hardware & Software Docs", icon: "?", summary: "Every component explained: purpose, examples, functions, interactions.", keywords: "documentation reference component help" },
    ],
  },
];

export const PAGES: (NavPage & { section: NavSection })[] = NAV.flatMap((s) => s.pages.map((p) => ({ ...p, section: s })));
export const PAGE_BY_SLUG = Object.fromEntries(PAGES.map((p) => [p.slug, p])) as Record<string, (typeof PAGES)[number]>;
export const sessionPath = (id: string, slug = "overview") => `/lab/session/${id}/${slug}`;
