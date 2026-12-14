"use client";
/**
 * Feature workspaces (VLAN, L2, L3, ACL, QoS, sFlow, LLDP, VXLAN, MC-LAG) are
 * generated from one definition table: live tables from every layer, one-click
 * CLI snippets that run on the shared console, show commands and the matching
 * guided demo. Nothing here talks to the switch except through the CLI.
 */
import { ask } from "@/components/ui/kit";
import { useArch, useSnapshot } from "@/lib/archsim/store";
import { SCENARIOS } from "@/lib/archsim/scenarios";
import type { DbName } from "@/lib/archsim/types";
import { CliButton, KvTable, Page, Section } from "../ui";

interface FeatureDef {
  intro: string;
  tables: { title: string; db: DbName; prefix?: string; filter?: (k: string) => boolean }[];
  snippets: { label: string; lines: string[] }[];
  shows: string[];
  scenario: string;
}

export const FEATURES: Record<string, FeatureDef> = {
  vlan: {
    intro: "A VLAN is created in CONFIG_DB, turned into a Linux bridge VLAN by vlanmgrd, a SAI VLAN object by orchagent, and a hardware VLAN entry by syncd. Membership is access (untagged + PVID) or trunk (tagged).",
    tables: [
      { title: "CONFIG_DB VLAN / VLAN_MEMBER (intent)", db: "CONFIG_DB", filter: (k) => k.startsWith("VLAN|") || k.startsWith("VLAN_MEMBER|") },
      { title: "STATE_DB (ready)", db: "STATE_DB", filter: (k) => k.startsWith("VLAN_TABLE|") || k.startsWith("VLAN_MEMBER_TABLE|") },
      { title: "ASIC VLAN table (hardware)", db: "HW_VLAN" },
    ],
    snippets: [
      { label: "VLAN 100 on Ethernet4 + Ethernet8 (access)", lines: ["configure terminal", "vlan 100", "exit", "interface Ethernet4", "switchport access Vlan 100", "exit", "interface Ethernet8", "switchport access Vlan 100", "end"] },
      { label: "Trunk VLANs 100,200 on Ethernet12", lines: ["configure terminal", "vlan 200", "exit", "interface Ethernet12", "switchport trunk allowed Vlan 100,200", "end"] },
      { label: "Remove VLAN 200", lines: ["configure terminal", "interface Ethernet12", "no switchport trunk allowed Vlan 200", "exit", "no vlan 200", "end"] },
    ],
    shows: ["show vlan brief", "sonic-db-cli ASIC_DB keys *VLAN*", "asic-dump vlan"],
    scenario: "access-trunk",
  },
  l2: {
    intro: "The ASIC learns source MACs at line rate, floods unknown unicast and broadcast, and forwards known unicast to one port. syncd copies learned entries to ASIC_DB; FdbOrch to STATE_DB.",
    tables: [
      { title: "ASIC FDB (hardware)", db: "HW_FDB" },
      { title: "STATE_DB FDB_TABLE", db: "STATE_DB", prefix: "FDB_TABLE|" },
      { title: "ASIC_DB FDB entries", db: "ASIC_DB", filter: (k) => k.includes("FDB_ENTRY") },
    ],
    snippets: [{ label: "VLAN 10 on Ethernet0/4/8", lines: ["configure terminal", "vlan 10", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet4", "switchport access Vlan 10", "exit", "interface Ethernet8", "switchport access Vlan 10", "end"] }],
    shows: ["show mac address-table", "asic-dump fdb"],
    scenario: "l2-unicast",
  },
  l3: {
    intro: "Router interfaces (SVIs or routed ports) become SAI ROUTER_INTERFACEs; connected and static/BGP/OSPF routes go zebra → fpmsyncd → APPL_DB → RouteOrch → LPM table. Next hops need a resolved neighbour (kernel ARP/ND → neighsyncd).",
    tables: [
      { title: "FRR RIB (zebra)", db: "DAEMON", prefix: "frr|rib|" },
      { title: "Hardware routes (LPM)", db: "HW_ROUTE" },
      { title: "Hardware host / next-hop table", db: "HW_NEIGH" },
      { title: "Kernel neighbours", db: "KERNEL", prefix: "neigh|" },
    ],
    snippets: [
      { label: "SVIs Vlan10/Vlan20", lines: ["configure terminal", "vlan 10", "exit", "vlan 20", "exit", "interface Ethernet0", "switchport access Vlan 10", "exit", "interface Ethernet8", "switchport access Vlan 20", "exit", "interface Vlan 10", "ip address 192.168.10.1/24", "exit", "interface Vlan 20", "ip address 192.168.20.1/24", "end"] },
      { label: "Static route 10.1.0.0/16", lines: ["configure terminal", "ip route 10.1.0.0/16 192.168.20.20", "end"] },
    ],
    shows: ["show ip route", "show ip arp", "show ipv6 neighbors", "asic-dump route"],
    scenario: "l3-routing",
  },
  acl: {
    intro: "AclOrch reads ACL_TABLE / ACL_RULE straight from CONFIG_DB and installs TCAM entries (key/mask + priority + action + counter). KLISH adds an implicit DEFAULT_RULE deny.",
    tables: [
      { title: "CONFIG_DB ACL_TABLE / ACL_RULE", db: "CONFIG_DB", filter: (k) => k.startsWith("ACL_") },
      { title: "ACL TCAM (hardware)", db: "HW_ACL" },
    ],
    snippets: [{ label: "Block telnet to 192.168.20.20 on Ethernet0", lines: ["configure terminal", "ip access-list BLOCK-TELNET", "seq 10 deny tcp any host 192.168.20.20 eq 23", "seq 20 permit ip any any", "exit", "interface Ethernet0", "ip access-group BLOCK-TELNET in", "end"] }],
    shows: ["show ip access-lists", "asic-dump acl"],
    scenario: "acl",
  },
  qos: {
    intro: "DSCP → TC → queue is chosen at ingress; congestion happens at egress in the MMU. Queues 5–7 are strict priority, 0–4 share bandwidth by DWRR (illustrative profile).",
    tables: [{ title: "Egress & CPU queues (hardware counters)", db: "HW_QOS" }],
    snippets: [{ label: "Make Ethernet8 a 10G port (to congest it)", lines: ["configure terminal", "interface Ethernet8", "speed 10000", "end"] }],
    shows: ["show queue counters", "show queue counters CPU"],
    scenario: "qos",
  },
  sflow: {
    intro: "sflowmgrd programs a per-port 1-in-N sampler (default speed-based); SflowOrch shares one SAMPLEPACKET per rate. Sampled copies go to the CPU, hsflowd exports sFlow v5 on UDP 6343.",
    tables: [
      { title: "CONFIG_DB sFlow", db: "CONFIG_DB", filter: (k) => k.startsWith("SFLOW") },
      { title: "Hardware samplers", db: "HW_SAMPLER" },
      { title: "hsflowd", db: "DAEMON", prefix: "hsflowd|" },
    ],
    snippets: [{ label: "Sample Ethernet0 1-in-256 → 10.10.10.100", lines: ["configure terminal", "sflow collector 10.10.10.100", "interface Ethernet0", "sflow sampling-rate 256", "exit", "sflow enable", "end"] }],
    shows: ["show sflow", "tcpdump -i eth0 udp port 6343"],
    scenario: "sflow",
  },
  lldp: {
    intro: "LLDPDUs (01:80:C2:00:00:0E) are never bridged; the CoPP trap delivers them to the CPU, lldpd parses them and lldp_syncd writes APPL_DB.",
    tables: [
      { title: "APPL_DB LLDP_ENTRY_TABLE", db: "APPL_DB", prefix: "LLDP_ENTRY_TABLE:" },
      { title: "CPU traps (CoPP)", db: "HW_TRAP" },
    ],
    snippets: [],
    shows: ["show lldp table", "tcpdump -i any lldp"],
    scenario: "lldp",
  },
  vxlan: {
    intro: "A VTEP terminates VXLAN (decap before VLAN classification) and encapsulates frames whose destination MAC lives behind a remote VTEP.",
    tables: [
      { title: "CONFIG_DB VXLAN", db: "CONFIG_DB", filter: (k) => k.startsWith("VXLAN") },
      { title: "Hardware tunnel / VNI tables", db: "HW_TUNNEL" },
    ],
    snippets: [{ label: "VTEP 1.1.1.1, VNI 10010 ↔ VLAN 10", lines: ["configure terminal", "vlan 10", "exit", "interface vxlan vtep1", "source-ip 1.1.1.1", "map vni 10010 vlan 10", "end"] }],
    shows: ["show vxlan tunnel"],
    scenario: "vxlan",
  },
  mclag: {
    intro: "teamd runs LACP for PortChannels; iccpd syncs with the MC-LAG peer and, when a member PortChannel fails, re-points its MACs to the peer-link.",
    tables: [
      { title: "CONFIG_DB PortChannel / MC-LAG", db: "CONFIG_DB", filter: (k) => k.startsWith("PORTCHANNEL") || k.startsWith("MCLAG") },
      { title: "Hardware LAGs", db: "HW_LAG" },
      { title: "STATE_DB MC-LAG", db: "STATE_DB", filter: (k) => k.startsWith("MCLAG") || k.startsWith("LAG_TABLE") },
    ],
    snippets: [],
    shows: ["show mclag brief", "show portchannel summary"],
    scenario: "mclag",
  },
};

function FeaturePage({ id }: { id: string }) {
  const f = FEATURES[id];
  const snap = useSnapshot();
  const runScenario = useArch((s) => s.runScenario);
  const sc = SCENARIOS.find((s) => s.id === f.scenario);
  return (
    <Page>
      <div className="flex flex-wrap items-start gap-3">
        <p className="max-w-3xl flex-1 text-xs leading-relaxed text-fg2">{f.intro}</p>
        {sc && (
          <button className="btn-primary text-xs" onClick={async () => (await ask({ title: `Run “${sc.title}”?`, body: "It starts from a freshly reset switch, for every connected tab. Save a snapshot first if you want to keep the present state.", actions: [{ id: "yes", label: "Reset and run", tone: "primary" }] })) && runScenario(sc.id)}>
            ▶ Demo: {sc.title}
          </button>
        )}
      </div>
      <div className="grid gap-3 xl:grid-cols-[1fr_320px]">
        <div className="space-y-3">
          {f.tables.map((t) => {
            const rows = Object.entries(snap.dbs[t.db] ?? {}).filter(([k]) => (t.prefix ? k.startsWith(t.prefix) : t.filter ? t.filter(k) : true));
            return (
              <Section key={t.title} title={`${t.title} · ${rows.length}`}>
                <KvTable rows={rows.slice(0, 200)} />
              </Section>
            );
          })}
        </div>
        <div className="space-y-3">
          {f.snippets.length > 0 && (
            <Section title="Configure (runs on the shared CLI)">
              <div className="space-y-1.5">
                {f.snippets.map((s) => (
                  <div key={s.label}>
                    <CliButton lines={["end", ...s.lines]} label={`▶ ${s.label}`} />
                    <pre className="mt-0.5 whitespace-pre-wrap rounded bg-sunken p-1.5 text-[10.5px] text-code">{s.lines.join("\n")}</pre>
                  </div>
                ))}
              </div>
            </Section>
          )}
          <Section title="Verify">
            <div className="flex flex-wrap gap-1">
              {f.shows.map((c) => (
                <CliButton key={c} lines={["end", c]} label={c} title="Runs on the shared console — output appears in the terminal" />
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted">Output appears in the Terminal panel at the bottom.</p>
          </Section>
        </div>
      </div>
    </Page>
  );
}

export const featurePage = (id: string) => {
  const P = () => <FeaturePage id={id} />;
  P.displayName = `Feature_${id}`;
  return P;
};
