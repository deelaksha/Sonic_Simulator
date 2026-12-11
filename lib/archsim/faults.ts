/**
 * Controlled-failure catalog for debugging mode. Each fault names the component
 * where the flow breaks, the symptom a learner would observe, the root cause, and
 * the real SONiC commands used to find it.
 */
import { FaultId } from "./types";
import type { Op } from "./scenarios";

export interface FaultDef {
  id: FaultId;
  name: string;
  component: string;
  appliesTo: "config" | "packet";
  symptom: string;
  rootCause: string;
  debug: string[];
  /** One-click reproduction: setup runs without the fault, ops run with it. */
  repro: { setup: Op[]; ops: Op[] };
}

const c = (...l: string[]): Op[] => l.map((x) => ({ c: x }));
const VLAN10 = c("configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport access Vlan 10", "end");
const PKT_A = { inPort: "Ethernet0", srcMac: "00:00:00:00:00:0a", dstMac: "00:00:00:00:00:0b" };
const PKT_B = { inPort: "Ethernet4", srcMac: "00:00:00:00:00:0b", dstMac: "00:00:00:00:00:0a", srcIp: "192.168.10.20", dstIp: "192.168.10.10" };

export const FAULTS: FaultDef[] = [
  {
    id: "cli_validation",
    name: "CLI validation failure",
    component: "cvl",
    appliesTo: "config",
    symptom: "Every config command is rejected with a CVL error; nothing reaches CONFIG_DB.",
    rootCause:
      "CVL (Config Validation Library) validates the transformer's CONFIG_DB-shaped data against the sonic-*.yang schema " +
      "(range, leafref, must, when). Here a constraint is (wrongly) failing — e.g. a stale YANG model or a leafref that points at the wrong table — " +
      "so translib aborts the transaction and the REST server returns 400.",
    debug: [
      "show running-configuration",
      "sonic-db-cli CONFIG_DB keys '*'",
      "sudo grep -i cvl /var/log/syslog",
      "docker exec -it mgmt-framework cat /usr/sbin/cvl/conf/cvl_cfg.json   # raise TRACE_LEVEL",
    ],
    repro: { setup: [], ops: c("configure terminal", "vlan 100", "end", "show vlan brief") },
  },
  {
    id: "bad_transformer",
    name: "Incorrect transformer output",
    component: "xfmr",
    appliesTo: "config",
    symptom: "The command succeeds, but CONFIG_DB holds different data than was typed (e.g. tagged instead of untagged, wrong VLAN key).",
    rootCause:
      "A transformer (xfmr_*.go key/field callback) maps the OpenConfig request to the wrong CONFIG_DB key or field value. " +
      "Everything downstream faithfully programs the wrong intent, so the bug is invisible until traffic fails.",
    debug: [
      "show running-configuration",
      "sonic-db-cli CONFIG_DB hgetall 'VLAN_MEMBER|Vlan10|Ethernet0'",
      "curl -k https://localhost/restconf/data/openconfig-interfaces:interfaces/interface=Ethernet0",
      "Compare the REST GET (OpenConfig view) with CONFIG_DB — they disagree",
    ],
    repro: { setup: c("configure terminal", "vlan 10", "end"), ops: [...c("configure terminal", "interface Ethernet0", "switchport access Vlan 10", "end", "show running-configuration"), { p: PKT_A }] },
  },
  {
    id: "missing_configdb",
    name: "Missing CONFIG_DB entry",
    component: "config_db",
    appliesTo: "config",
    symptom: "The CLI returns success but the entry never appears in CONFIG_DB; no daemon reacts.",
    rootCause:
      "The redis write for the transaction was lost (e.g. the DB transaction was discarded, or a write went to the wrong DB index / a DB that was flushed). " +
      "Because translib already returned 204, the operator sees success while CONFIG_DB is unchanged.",
    debug: [
      "sonic-db-cli CONFIG_DB keys '*VLAN*'",
      "redis-cli -n 4 monitor   # watch writes arrive (CONFIG_DB is db 4)",
      "show running-configuration",
    ],
    repro: { setup: [], ops: c("configure terminal", "vlan 100", "end", "show vlan brief", "sonic-db-cli CONFIG_DB keys VLAN*") },
  },
  {
    id: "swss_failure",
    name: "SWSS processing failure",
    component: "orchagent",
    appliesTo: "config",
    symptom: "CONFIG_DB and APPL_DB are correct but ASIC_DB and the hardware are untouched.",
    rootCause:
      "orchagent pops the APPL_DB task but fails to process it (missing dependency, an exception in an Orch's doTask, or the task is left in m_toSync to be retried forever). " +
      "Nothing is written to ASIC_DB, so syncd never programs the ASIC.",
    debug: [
      "sudo grep -i orchagent /var/log/syslog | tail",
      "sonic-db-cli APPL_DB keys '*'   vs   sonic-db-cli ASIC_DB keys '*'",
      "docker exec swss supervisorctl status",
      "swssloglevel -l DEBUG -c orchagent",
    ],
    repro: { setup: [], ops: c("configure terminal", "vlan 100", "end", "sonic-db-cli APPL_DB keys VLAN*", "sonic-db-cli ASIC_DB keys *VLAN*") },
  },
  {
    id: "db_mismatch",
    name: "CONFIG_DB / ASIC_DB mismatch",
    component: "asic_db",
    appliesTo: "config",
    symptom: "CONFIG_DB says one thing, ASIC_DB (and therefore the hardware) another.",
    rootCause:
      "orchagent translated the APPL_DB entry into SAI attributes incorrectly (e.g. tagging mode or VLAN id), so ASIC_DB — the SAI view syncd programs from — diverges from CONFIG_DB intent.",
    debug: [
      "sonic-db-cli ASIC_DB keys '*VLAN_MEMBER*'",
      "sonic-db-cli ASIC_DB hgetall '<key>'",
      "dump state vlan Vlan10   # cross-DB view of one object",
      "show vlan brief",
    ],
    repro: { setup: c("configure terminal", "vlan 10", "end"), ops: c("configure terminal", "interface Ethernet0", "switchport access Vlan 10", "end", "sonic-db-cli CONFIG_DB hgetall VLAN_MEMBER|Vlan10|Ethernet0", "sonic-db-cli ASIC_DB keys *VLAN_MEMBER*", "asic-dump vlan") },
  },
  {
    id: "sai_failure",
    name: "SAI programming failure",
    component: "sai",
    appliesTo: "config",
    symptom: "ASIC_DB has the object but the hardware table does not; syncd logs SAI_STATUS_FAILURE.",
    rootCause:
      "The vendor SAI call returned an error (SAI_STATUS_FAILURE / INSUFFICIENT_RESOURCES — table full, unsupported attribute). " +
      "In real SONiC, orchagent's handleSaiCreateStatus usually aborts on this; the hardware never gets the entry.",
    debug: [
      "sudo grep -E 'syncd|SAI_STATUS' /var/log/syslog | tail",
      "less /var/log/swss/sairedis.rec   # every SAI call orchagent issued",
      "docker exec syncd saidump | less",
      "crm show resources all   # table exhaustion?",
    ],
    repro: { setup: [], ops: c("configure terminal", "vlan 100", "end", "sonic-db-cli ASIC_DB keys *SAI_OBJECT_TYPE_VLAN:*", "asic-dump vlan") },
  },
  {
    id: "vlan_member_mismatch",
    name: "VLAN membership mismatch",
    component: "sdk",
    appliesTo: "config",
    symptom: "Every DB shows the port in the VLAN, but traffic on it is dropped by the ASIC's ingress VLAN filter.",
    rootCause:
      "The SDK reported success but the hardware VLAN membership bitmap was not updated (an SDK bug or a port-map mismatch). " +
      "Only a hardware-table dump reveals it — the DBs all agree with each other.",
    debug: ['bcmcmd "vlan show"   (Broadcom) / asic-dump vlan', "show vlan brief", "show interface counters   # RX_DRP grows"],
    repro: { setup: c("configure terminal", "vlan 10", "end"), ops: [...c("configure terminal", "interface Ethernet0", "switchport access Vlan 10", "end", "show vlan brief", "asic-dump vlan"), { p: PKT_A }] },
  },
  {
    id: "incorrect_fdb",
    name: "Incorrect FDB entry",
    component: "asic",
    appliesTo: "packet",
    symptom: "Learned MACs point at the wrong port; known unicast goes out the wrong interface.",
    rootCause:
      "The hardware learned the source MAC against the wrong port (port-map / learning-engine fault). Forwarding is now deterministic but wrong; " +
      "the FDB notification copies the wrong port into ASIC_DB and STATE_DB.",
    debug: ["show mac address-table", 'bcmcmd "l2 show"  / asic-dump fdb', "sonic-db-cli ASIC_DB keys '*FDB_ENTRY*'", "sonic-clear fdb all"],
    repro: { setup: VLAN10, ops: [{ p: PKT_A }, { p: PKT_B }, ...c("show mac address-table")] },
  },
  {
    id: "cpu_trap_failure",
    name: "CPU trap failure",
    component: "asic",
    appliesTo: "packet",
    symptom: "LLDP neighbours, ARP, BGP sessions never come up: control packets never reach the CPU.",
    rootCause:
      "The host-interface traps / CoPP entries are missing in hardware, so the ASIC drops (or just forwards) control-plane packets instead of trapping them to the CPU queue.",
    debug: [
      "sonic-db-cli APPL_DB keys 'COPP_TABLE*'",
      "sonic-db-cli ASIC_DB keys '*HOSTIF_TRAP*'",
      "show queue counters CPU   # CPU queues stay at 0",
      "sudo tcpdump -i Ethernet0 ether proto 0x88cc   # nothing arrives",
    ],
    repro: { setup: [], ops: [{ p: { inPort: "Ethernet0", protocol: "lldp", srcMac: "00:1c:73:aa:bb:01" } }, ...c("show lldp table", "tcpdump -i Ethernet0")] },
  },
  {
    id: "sflow_failure",
    name: "sFlow sampling failure",
    component: "asic",
    appliesTo: "packet",
    symptom: "sFlow is enabled and configured but the collector receives no flow samples.",
    rootCause:
      "The hardware sampler was not attached to the port (SAMPLEPACKET object not bound / sampler disabled), so the ASIC never copies sampled packets to the CPU and hsflowd has nothing to export.",
    debug: ["show sflow", "show sflow interface", "sonic-db-cli ASIC_DB keys '*SAMPLEPACKET*'", "sudo tcpdump -i any udp port 6343"],
    repro: { setup: [...VLAN10, { p: PKT_B }, ...c("configure terminal", "sflow collector 10.10.10.100", "interface Ethernet0", "sflow sampling-rate 256", "exit", "sflow enable", "end")], ops: [{ p: { ...PKT_A, count: 1024 } }, ...c("show sflow")] },
  },
];

export const FAULT_BY_ID = Object.fromEntries(FAULTS.map((f) => [f.id, f])) as Record<FaultId, FaultDef>;
