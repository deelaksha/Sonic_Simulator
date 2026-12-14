/** Missions on the spanning tree lab (lib/labs/stp-lab.ts: SW1/SW2/SW3 in a ring, H1/H2/H3 192.168.10.11-13 in VLAN 10). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";

const TOPOLOGY =
  "SW1 (root), SW2 and SW3 in a ring: SW1 Ethernet0 - SW2 Ethernet0, SW1 Ethernet1 - SW3 Ethernet0, SW2 Ethernet1 - SW3 Ethernet1. H1 192.168.10.11, H2 .12 and H3 .13 on Ethernet2 of each, all in VLAN 10.";

/** A broadcast that nobody answers (the ARP request for an unused address) crosses the ring and ends. */
const broadcastEnds = (c: CheckCtx) => {
  const events = c.trace("H1", "192.168.10.99");
  return events.some((e) => e.type === "FRAME_FLOODED") && !events.some((e) => /layer-2 loop/.test(e.message));
};
const ringUp = (c: CheckCtx) => ["SW1", "SW2", "SW3"].every((s) => ["Ethernet0", "Ethernet1"].every((p) => c.dev(s).interfaces.some((i) => i.name === p && i.operState === "up" && i.adminState === "up")));

registerMission({
  id: "stp-trouble-loop",
  labId: "stp",
  kind: "troubleshoot",
  level: "intermediate",
  title: "One ping, and the ring goes mad",
  summary: "SW3 was replaced. Since then the hosts H1, H2 and H3 lose contact with each other, and the port counters between the switches grow very fast. All cables are in and all links are up. The ring must stay: it protects against a broken cable.",
  inject(api) {
    api.runCliScript(api.deviceId("SW3"), ["configure terminal", "no spanning-tree mode", "end"]);
  },
  objectives: [
    {
      id: "no-loop",
      title: "A broadcast from H1 no longer circles in the ring",
      hints: [
        "Ping 192.168.10.13 from H1 and look at the activity list. How often does the same ARP request cross SW1?",
        "In a ring of three switches, one port must be blocked (BLK). Run `show spanning-tree` on each switch and look for it.",
        "SW3 does not run spanning tree: configure terminal, then: spanning-tree mode rapid-pvst",
      ],
      check: broadcastEnds,
    },
    { id: "reach", title: "H1 reaches H2 and H3", check: (c) => c.ping("H1", "192.168.10.12") && c.ping("H1", "192.168.10.13") },
    { id: "ring", title: "All three links of the ring are still up", check: ringUp },
  ],
  topology: TOPOLOGY,
  expected: "The hosts reach each other, and one port of the ring is blocked.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 192.168.10.13", look: "H1 is cut off from H3, although all links are up.", shows: /Destination Host Unreachable/ },
    { device: "SW3", klish: "show spanning-tree", look: "On one of the three switches, one port of the ring must have the status BLK.", shows: /disabled on this switch/ },
    { device: "SW1", shell: "show mac address-table", look: "H1 is connected to Ethernet2. On which port did SW1 learn its MAC address (see `ip link` on H1)?" },
  ],
  traceHint: "The same ARP request crosses each switch again and again, and the MAC address of H1 moves from port to port. In a real network this never ends. The simulator follows a frame over 16 switches and then says: 'layer-2 loop in VLAN 10 ... (broadcast storm)'.",
  rootCause: "Spanning tree is switched off on SW3, so no port of the ring is blocked.",
  solution: [{ device: "SW3", klish: ["configure terminal", "spanning-tree mode rapid-pvst", "end"], waitMs: 4000 }],
  explanation:
    "An Ethernet frame has no TTL. In a ring, a broadcast goes round for ever and is copied to every host each time. The switches also see the source address come from the wrong side and learn it there, so replies go the wrong way. Spanning tree blocks one port of the ring and opens it again only when another link fails. SW1 and SW2 could not prevent the loop: SW3 sent no BPDUs, so they did not know that the ring was closed.",
});
