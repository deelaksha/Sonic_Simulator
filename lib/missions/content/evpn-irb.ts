/** Missions on the EVPN symmetric IRB lab (lib/labs/evpn-irb-lab.ts: LEAF1-3 under SPINE, tenant Vrf-red with L3 VNI 50000, VLAN 10 = VNI 10010, VLAN 20 = VNI 10020, anycast gateways). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";

const TOPOLOGY =
  "LEAF1 (VTEP 10.0.0.1) with H1 10.1.0.11; LEAF2 (VTEP 10.0.0.2) with H2 10.2.0.22; LEAF3 (VTEP 10.0.0.3) with H3 10.1.0.13 and H4 10.2.0.24. All leaves connect to SPINE. The tenant VRF is Vrf-red.";

/** A BGP (EVPN-imported) route in Vrf-red for prefix via the given VTEP. */
const vrfRouteVia = (c: CheckCtx, leaf: string, prefix: string, vtep: string) => {
  const [dst, len] = prefix.split("/");
  return c.dev(leaf).routingTable.some((r) => r.destination === dst && r.prefix === Number(len) && r.vrf === "Vrf-red" && r.type === "bgp" && r.nextHop === vtep);
};
/** VRF → L3 VNI mapping shown by `show vxlan vrfvnimap`. */
const l3vni = (c: CheckCtx, leaf: string) => c.shell(leaf, "show vxlan vrfvnimap").match(/Vrf-red\s*\|\s*(\d+)/)?.[1];

registerMission({
  id: "evpn-irb-new-subnet",
  labId: "evpn-irb",
  kind: "mission",
  level: "intermediate",
  title: "Add a tenant subnet on LEAF2",
  summary:
    "The red tenant needs a new subnet 10.3.0.0/24 (gateway 10.3.0.1) on LEAF2 in VLAN 30. Find out how LEAF1 learns the tenant's remote subnets today, then add the new subnet on LEAF2 only and make sure the other leaves route to it over the L3 VNI.",
  objectives: [
    {
      id: "routes",
      title: "On LEAF1, find the EVPN route that carries 10.2.0.0/24",
      hints: [
        "In LEAF1's Linux shell: show bgp l2vpn evpn — type-5 routes look like [5]:[0]:[24]:[10.2.0.0].",
        "show ip route vrf Vrf-red shows where they land: B>* 10.2.0.0/24 via 10.0.0.2, Vlan500 (the L3 VNI SVI).",
      ],
      check: (c) => c.typed("LEAF1", /show bgp l2vpn evpn/) && vrfRouteVia(c, "LEAF1", "10.2.0.0/24", "10.0.0.2"),
    },
    {
      id: "routed",
      title: "Ping H2 (10.2.0.22) from H1 — routed across the fabric",
      hints: ["H1's gateway is the anycast address 10.1.0.1 on LEAF1; LEAF1 routes in Vrf-red and tunnels the packet with VNI 50000 to LEAF2."],
      check: (c) => c.typed("H1", /ping .*10\.2\.0\.22/) && c.ping("H1", "10.2.0.22"),
    },
    {
      id: "subnet",
      title: "LEAF1 learns 10.3.0.0/24 from LEAF2 (10.0.0.2) in Vrf-red",
      hints: [
        "On LEAF2 create the VLAN and an SVI in the tenant VRF — the VRF's BGP instance already has `advertise ipv4 unicast` and exports connected subnets as type-5 routes.",
        "LEAF2: configure terminal → vlan 30 → interface Vlan 30 → ip vrf forwarding Vrf-red → ip address 10.3.0.1/24",
        "Bind the VRF before the address: an address configured first would land in the default VRF.",
      ],
      check: (c) => vrfRouteVia(c, "LEAF1", "10.3.0.0/24", "10.0.0.2") && vrfRouteVia(c, "LEAF3", "10.3.0.0/24", "10.0.0.2"),
    },
    {
      id: "reach",
      title: "H1 reaches the new gateway 10.3.0.1",
      check: (c) => c.ping("H1", "10.3.0.1"),
    },
  ],
  solution: [
    { device: "LEAF1", shell: ["exit", "show bgp l2vpn evpn", "show ip route vrf Vrf-red"] },
    { device: "H1", shell: ["ping -c 1 10.2.0.22"] },
    { device: "LEAF2", klish: ["configure terminal", "vlan 30", "interface Vlan 30", "ip vrf forwarding Vrf-red", "ip address 10.3.0.1/24", "end"], waitMs: 5000 },
  ],
  explanation:
    "In symmetric IRB each leaf routes in the tenant VRF and sends routed traffic to the egress VTEP with the VRF's L3 VNI (50000) and the egress router MAC. Remote subnets reach the VRF as EVPN type-5 (IP prefix) routes carrying the L3 VNI's route target and the Router MAC extended community (RFC 9136); hosts additionally appear as type-2 MAC+IP routes. Because Vrf-red's BGP instance has `advertise ipv4 unicast`, LEAF2's new connected subnet was exported as [5]:[0]:[24]:[10.3.0.0] and installed on LEAF1 and LEAF3 via 10.0.0.2 — no change was needed on the other leaves.",
});

registerMission({
  id: "evpn-irb-trouble-l3vni",
  labId: "evpn-irb",
  kind: "troubleshoot",
  level: "advanced",
  title: "LEAF2 is cut off from routed traffic",
  summary:
    "LEAF2 was re-provisioned last night. Since then H1 (10.1.0.11) can no longer reach H2 (10.2.0.22); H1 still reaches H4 (10.2.0.24) on LEAF3 and H3 in its own subnet. Fix it without changing LEAF1, LEAF3 or the SPINE.",
  inject(api) {
    const l2 = api.deviceId("LEAF2");
    for (const cmd of ["exit", "config vrf del_vrf_vni_map Vrf-red", "config vxlan map del vtep1 500 50000", "config vxlan map add vtep1 500 50001", "config vrf add_vrf_vni_map Vrf-red 50001", "sonic-cli"]) api.exec(l2, cmd);
  },
  objectives: [
    {
      id: "reach",
      title: "H1 reaches H2",
      hints: [
        "On LEAF1, `show ip route vrf Vrf-red`: is there a route to 10.2.0.0/24 via LEAF2 (10.0.0.2)? Then look at the EVPN routes LEAF2 sends: `show bgp l2vpn evpn`.",
        "Compare the route targets: LEAF2's type-5 route carries RT:65002:50001 while every other leaf uses …:50000. `show evpn vni` / `show vxlan vrfvnimap` on LEAF2.",
        "LEAF2's tenant VRF must use L3 VNI 50000: config vrf del_vrf_vni_map Vrf-red · config vxlan map del vtep1 500 50001 · config vxlan map add vtep1 500 50000 · config vrf add_vrf_vni_map Vrf-red 50000",
      ],
      check: (c) => c.ping("H1", "10.2.0.22"),
    },
    {
      id: "l3vni",
      title: "All leaves use L3 VNI 50000 and LEAF1 routes 10.2.0.0/24 via LEAF2",
      check: (c) => ["LEAF1", "LEAF2", "LEAF3"].every((l) => l3vni(c, l) === "50000") && vrfRouteVia(c, "LEAF1", "10.2.0.0/24", "10.0.0.2"),
    },
  ],
  topology: TOPOLOGY,
  expected: "H1 reaches H2 on LEAF2 through the tenant VRF, as it reaches H4 on LEAF3.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 10.2.0.22", look: "H2 is in another subnet, so the packet must be routed between the leaves.", shows: /100% packet loss/ },
    { device: "LEAF2", shell: "show vxlan vrfvnimap", look: "Which VNI has the VRF of the tenant on this leaf?", shows: /Vrf-red \| 50001/ },
    { device: "LEAF1", shell: "show vxlan vrfvnimap", look: "Compare it with a leaf that works." },
    { device: "LEAF1", klish: "show bgp l2vpn evpn", look: "The route targets (RT) of the routes from LEAF2 end in another number than those of LEAF3.", shows: /RT:65002:50001/ },
  ],
  traceHint: "The echo request reaches H2 by a detour through LEAF3, and H2 answers. The reply ends at LEAF2: 'no route to 10.1.0.11'.",
  rootCause: "On LEAF2 the VRF Vrf-red uses the L3 VNI 50001. All other leaves use 50000.",
  solution: [
    {
      device: "LEAF2",
      shell: ["exit", "config vrf del_vrf_vni_map Vrf-red", "config vxlan map del vtep1 500 50001", "config vxlan map add vtep1 500 50000", "config vrf add_vrf_vni_map Vrf-red 50000"],
      waitMs: 10000,
    },
  ],
  explanation:
    "The L3 VNI is the number that routed packets of a tenant carry between the leaves, and it is also part of the route target. A leaf imports only routes with its own route target. So LEAF2 and the other leaves ignored each other's routes for Vrf-red. The L3 VNI of a tenant must be the same on every leaf (RFC 9135).",
});

registerMission({
  id: "evpn-irb-trouble-l2vni",
  labId: "evpn-irb",
  kind: "troubleshoot",
  level: "intermediate",
  title: "Same subnet, no reachability",
  summary:
    "H1 (10.1.0.11 on LEAF1) and H3 (10.1.0.13 on LEAF3) are in the same subnet but cannot ping each other; H1 still reaches H2 on LEAF2 and H3 reaches H4. Fix it without changing LEAF1 or LEAF2.",
  inject(api) {
    const l3 = api.deviceId("LEAF3");
    for (const cmd of ["exit", "config vxlan map del vtep1 10 10010", "sonic-cli"]) api.exec(l3, cmd);
  },
  objectives: [
    {
      id: "reach",
      title: "H1 reaches H3",
      hints: [
        "Same subnet means bridging: H1's ARP for 10.1.0.13 must be answered by LEAF1 (ARP suppression) or flooded to the other VTEPs of VNI 10010. `show evpn arp-cache vni 10010` on LEAF1.",
        "`show evpn vni` on LEAF1: VNI 10010 has 0 remote VTEPs. Which leaf should be in its flood list, and what does `show vxlan vlanvnimap` say there?",
        "LEAF3 has no VLAN 10 → VNI 10010 mapping: in LEAF3's Linux shell, config vxlan map add vtep1 10 10010",
      ],
      check: (c) => c.ping("H1", "10.1.0.13"),
    },
    {
      id: "flood",
      title: "VNI 10010 on LEAF1 lists LEAF3 as a remote VTEP, routed traffic still works",
      check: (c) => /^10010\s+L2\s+\S+\s+\d+\s+\d+\s+1\s/m.test(c.shell("LEAF1", "show evpn vni")) && c.ping("H1", "10.2.0.22"),
    },
  ],
  topology: TOPOLOGY,
  expected: "H1 and H3 reach each other. They are in the same subnet 10.1.0.0/24, on different leaves.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 10.1.0.13", look: "'Destination Host Unreachable': H1 gets no ARP reply for H3.", shows: /Destination Host Unreachable/ },
    { device: "LEAF1", klish: "show evpn vni", look: "Compare the number of remote VTEPs of VNI 10010 with the number of leaves that have VLAN 10.", shows: /10010 +L2 +vtep1-10 +1 +0 +0 / },
    { device: "LEAF3", shell: "show vxlan vlanvnimap", look: "Which VLANs of LEAF3 have a VNI?", shows: /Total count : 2/ },
  ],
  traceHint: "The ARP request of H1 arrives at LEAF1 and goes no further: there is no 'VXLAN encap' event after it.",
  rootCause: "LEAF3 has no VNI for VLAN 10. The line VLAN 10 to VNI 10010 is missing.",
  solution: [{ device: "LEAF3", shell: ["exit", "config vxlan map add vtep1 10 10010"], waitMs: 10000 }],
  explanation:
    "Without the map, LEAF3 does not tell the other leaves that it belongs to VNI 10010, so LEAF1 does not send it any broadcast of VLAN 10. Routed traffic uses another VNI, the L3 VNI, and kept working. A VLAN that spans several leaves needs the same VNI map on each of them.",
});
