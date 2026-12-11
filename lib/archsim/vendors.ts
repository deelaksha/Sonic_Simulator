/**
 * Vendor profiles. Broadcom and Marvell switch silicon differ in pipeline order,
 * stage naming, SDK APIs and kernel drivers; the simulator reads all of that from
 * here so a new vendor is one more profile, not new engine code.
 *
 * SDK calls are representative of each SDK's public API families (Broadcom
 * XGS SDK `bcm_*`, Marvell CPSS `cpssDxCh*`); exact calls vary by SDK release
 * and by the vendor's SAI implementation.
 */

export type IngressStage = "parser" | "tunnel" | "vlan" | "l2" | "l3" | "acl" | "qos";

export type SdkOp =
  | "init"
  | "vlan"
  | "vlan_member"
  | "port"
  | "lag"
  | "rif"
  | "route"
  | "nexthop"
  | "neighbor"
  | "fdb"
  | "acl"
  | "sampler"
  | "tunnel"
  | "trap"
  | "isolation";

export interface VendorProfile {
  id: "broadcom" | "marvell";
  label: string;
  asic: string;
  asicShort: string;
  pciVendorId: string;
  cpu: string;
  cpuShort: string;
  arch: "x86_64" | "arm64";
  sdk: string;
  saiLib: string;
  kernelDriver: string;
  cpuPath: string;
  installer: string;
  asicConfig: string;
  /** Logical ingress order — vendors place the ACL/PCL TCAM differently. */
  ingressOrder: IngressStage[];
  stageLabels: Record<string, string>;
  sdkCalls: Record<SdkOp, string>;
  shell: string;
  notes: string[];
}

export const VENDORS: Record<VendorProfile["id"], VendorProfile> = {
  broadcom: {
    id: "broadcom",
    label: "Broadcom (StrataXGS)",
    asic: "Broadcom BCM56980 Tomahawk 3 (12.8 Tb/s)",
    asicShort: "BCM56980 TH3",
    pciVendorId: "14e4",
    cpu: "Intel Atom C3558 (x86_64, 4 cores)",
    cpuShort: "Intel Atom C3558",
    arch: "x86_64",
    sdk: "Broadcom XGS SDK (bcm_* API) linked into libsaibcm",
    saiLib: "libsaibcm.so (Broadcom SAI)",
    kernelDriver: "linux-kernel-bde + linux-user-bde + linux-bcm-knet",
    cpuPath: "KNET virtual netdevs (linux-bcm-knet) over PCIe DMA",
    installer: "sonic-broadcom.bin",
    asicConfig: "config.bcm (port map, SerDes lane map, MMU profile)",
    ingressOrder: ["parser", "tunnel", "vlan", "l2", "l3", "acl", "qos"],
    stageLabels: {
      a_in_serdes: "SerDes (PAM4 50G lanes)",
      a_in_mac: "MAC / PCS (CDMAC)",
      a_parser: "Ingress parser",
      a_tunnel: "Tunnel termination",
      a_vlan: "VLAN xlate / VFP + ingress VLAN",
      a_l2: "L2 lookup (L2X table)",
      a_l3: "L3 lookup (DEFIP LPM / L3 host)",
      a_acl: "IFP (Ingress Field Processor) TCAM + CoPP",
      a_qos: "Ingress QoS map (DSCP → TC)",
      a_sflow: "sFlow sampler",
      a_mmu: "MMU shared packet buffer",
      a_tm: "MMU admission (THDI/THDO)",
      a_queues: "Egress UC/MC queues",
      a_sched: "Scheduler (SP / WDRR)",
      a_rewrite: "EP: egress VLAN xlate / L3 rewrite",
      a_eg_mac: "MAC / PCS",
      a_eg_serdes: "SerDes",
      a_cpu: "CMIC: CPU port queues (CoPP)",
    },
    sdkCalls: {
      init: "bcm_init(unit) · soc_reset_init · SerDes firmware load",
      vlan: "bcm_vlan_create(unit, vid)",
      vlan_member: "bcm_vlan_port_add(unit, vid, pbmp, ubmp) · bcm_port_untagged_vlan_set",
      port: "bcm_port_enable_set(unit, port, enable) · bcm_port_speed_set",
      lag: "bcm_trunk_create(unit, 0, &tid) · bcm_trunk_set",
      rif: "bcm_l3_intf_create(unit, &l3_intf)",
      route: "bcm_l3_route_add(unit, &route)  /* DEFIP / LPM */",
      nexthop: "bcm_l3_egress_create(unit, 0, &egr, &egr_if)",
      neighbor: "bcm_l3_host_add(unit, &host)  /* L3 host table */",
      fdb: "bcm_l2_addr_add(unit, &l2addr)",
      acl: "bcm_field_entry_create · bcm_field_qualify_* · bcm_field_entry_install (IFP)",
      sampler: "bcm_port_sample_rate_set(unit, port, ingress_rate, 0)",
      tunnel: "bcm_vxlan_tunnel_initiator_create · bcm_vxlan_port_add",
      trap: "bcm_field_entry_install (CoPP) · bcm_rx_cosq_mapping_set",
      isolation: "bcm_port_egress_set (egress block mask)",
    },
    shell: 'bcmcmd "<cmd>"  (e.g. bcmcmd "l2 show", bcmcmd "vlan show")',
    notes: [
      "ACL (IFP) is evaluated after the L2/L3 lookups, so its action can override the forwarding decision.",
      "CPU-bound packets reach the kernel through KNET netdevs; tcpdump only sees those.",
    ],
  },
  marvell: {
    id: "marvell",
    label: "Marvell (Prestera DX)",
    asic: "Marvell Prestera 98CX8580 Falcon (12.8 Tb/s)",
    asicShort: "98CX8580 Falcon",
    pciVendorId: "11ab",
    cpu: "Marvell OCTEON / Armada (ARM64, 4 cores)",
    cpuShort: "Marvell ARM64 CPU",
    arch: "arm64",
    sdk: "Marvell CPSS (cpssDxCh* API) linked into Marvell SAI",
    saiLib: "libsai.so (Marvell SAI over CPSS)",
    kernelDriver: "mvcpss / prestera PCIe driver + mvMbusDrv",
    cpuPath: "CPSS NetIf rx/tx SDMA → kernel netdevs over PCIe",
    installer: "sonic-marvell-arm64.bin",
    asicConfig: "profile XML (port map, SerDes, buffer profile)",
    ingressOrder: ["parser", "tunnel", "vlan", "acl", "l2", "l3", "qos"],
    stageLabels: {
      a_in_serdes: "SerDes (Avago/Marvell 56G PAM4)",
      a_in_mac: "MAC / PCS (MTI)",
      a_parser: "Header parsing",
      a_tunnel: "TTI (tunnel termination & interface)",
      a_vlan: "TTI / VLAN assignment",
      a_l2: "Bridge engine (FDB)",
      a_l3: "Router engine (LPM)",
      a_acl: "IPCL (ingress policy TCAM) + CPU codes",
      a_qos: "QoS mapping (UP/DSCP → TC)",
      a_sflow: "STC (sampling to CPU)",
      a_mmu: "Packet buffer (BM / shared memory)",
      a_tm: "TxQ admission / tail-drop",
      a_queues: "TxQ queues",
      a_sched: "TxQ scheduler (SP / DWRR)",
      a_rewrite: "HA (header alteration)",
      a_eg_mac: "MAC / PCS",
      a_eg_serdes: "SerDes",
      a_cpu: "CPU port: CPU codes → SDMA queues",
    },
    sdkCalls: {
      init: "cpssInitSystem · cpssDxChHwPpPhase1Init/Phase2Init · SerDes init",
      vlan: "cpssDxChBrgVlanEntryWrite(devNum, vlanId, &members, &tagging, &vlanInfo, &taggingCmd)",
      vlan_member: "cpssDxChBrgVlanMemberSet(devNum, vlanId, portNum, isMember, isTagged, taggingCmd)",
      port: "cpssDxChPortEnableSet(devNum, portNum, enable) · cpssDxChPortModeSpeedSet",
      lag: "cpssDxChTrunkMembersSet(devNum, trunkId, ...)",
      rif: "cpssDxChIpRouterMacSaBaseSet · cpssDxChBrgVlanIpUcRouteEnable",
      route: "cpssDxChIpLpmIpv4UcPrefixAdd(lpmDbId, vrId, &ip, prefixLen, &nh, ...)",
      nexthop: "cpssDxChIpUcRouteEntriesWrite(devNum, baseIndex, &routeEntry, 1)",
      neighbor: "cpssDxChIpRouterArpAddrWrite(devNum, arpIndex, &mac)",
      fdb: "cpssDxChBrgFdbMacEntrySet(devNum, &macEntry)",
      acl: "cpssDxChPclRuleSet(devNum, tcamIndex, ruleFormat, ruleIndex, ..., &mask, &pattern, &action)",
      sampler: "cpssDxChStcIngressCountModeSet · cpssDxChStcReloadModeSet",
      tunnel: "cpssDxChTunnelStartEntrySet · cpssDxChTtiRuleSet",
      trap: "cpssDxChNetIfCpuCodeTableSet · cpssDxChPclRuleSet (CPU code)",
      isolation: "cpssDxChNstPortIsolationTableEntrySet",
    },
    shell: "vendor CPSS shell (Lua CLI) — use `asic-dump` here",
    notes: [
      "The IPCL TCAM is consulted before the bridge/router engines in this profile.",
      "CPU-bound packets carry a CPU code that selects the SDMA rx queue.",
    ],
  },
};
