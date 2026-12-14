/** Missions on the SRv6 lab (lib/labs/srv6-lab.ts: SW1 — SW2 — SW3, Vrf1 at both edges, micro-SIDs in between). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { peekFeatureState } from "../../models/feature-state";
import { mySids } from "../../protocols/srv6-config";
import { SRV6_RUNTIME, SidCounters } from "../../protocols/srv6-daemon";

const PC2 = "10.3.0.10";
const toPc2 = (c: CheckCtx) => c.dev("SW1").routingTable.find((r) => r.srv6 && r.destination === "10.3.0.0")?.srv6?.segments.join("/");
const sid = (c: CheckCtx, sw: string, prefix: string) => mySids(c.dev(sw)).find((s) => s.prefix === prefix);
const route = (last: string) => `vtysh -c "configure terminal" -c "ip route 10.3.0.0/24 sr0 segments fcbb:bbbb:2:3:${last}:: nexthop-vrf default vrf Vrf1"`;
const dt46 = (last: string) => `sonic-db-cli CONFIG_DB hset 'SRV6_MY_SIDS|loc3|fcbb:bbbb:3:${last}::/64' action uDT46 decap_vrf Vrf1 decap_dscp_mode uniform`;
const del = (last: string) => `sonic-db-cli CONFIG_DB del 'SRV6_MY_SIDS|loc3|fcbb:bbbb:3:${last}::/64'`;

registerMission({
  id: "srv6-steer",
  labId: "srv6",
  kind: "mission",
  level: "advanced",
  title: "One address, a whole path",
  summary:
    "SW1 sends the customer's IPv4 to fcbb:bbbb:2:3:fe04::, one IPv6 address with three instructions: through SW2, to SW3, into Vrf1. Read it, count it, then move the traffic to a new service SID of SW3, fcbb:bbbb:3:fe05::/64, and remove the old one.",
  objectives: [
    {
      id: "route",
      title: "Find the SID list of 10.3.0.0/24 on SW1",
      hints: ['SW1: vtysh -c "show ip route vrf Vrf1". The SIDs are behind "seg6".'],
      check: (c) => c.typed("SW1", /show ip route vrf Vrf1/),
    },
    {
      id: "count",
      title: "See PC1's pings counted at SW3's uDT46 SID",
      hints: [
        "The counters of the SIDs are off. SW3: sudo counterpoll srv6 enable",
        `PC1: ping ${PC2}, then on SW3: show srv6 stats. The chip's counters are copied every 10 seconds.`,
      ],
      check: (c) => c.typed("SW3", /show srv6 stats/) && Object.entries(peekFeatureState<SidCounters>(c.dev("SW3"), SRV6_RUNTIME) ?? {}).some(([p, s]) => /^fcbb:bbbb:3:fe0[45]::/.test(p) && s.packets > 0),
    },
    {
      id: "move",
      title: "SW3 has the uDT46 SID fcbb:bbbb:3:fe05::/64, SW1 uses it, and PC1 still reaches PC2",
      hints: [
        `Make the new SID first. SW3: ${dt46("fe05")}`,
        `A route with segments exists in FRR only. SW1: ${route("fe05")}`,
      ],
      check: (c) => sid(c, "SW3", "fcbb:bbbb:3:fe05::/64")?.vrf === "Vrf1" && toPc2(c) === "fcbb:bbbb:2:3:fe05::" && c.ping("PC1", PC2),
    },
    {
      id: "clean",
      title: "The old SID fcbb:bbbb:3:fe04::/64 is gone",
      hints: [`SW3: ${del("fe04")}`],
      check: (c) => !!sid(c, "SW3", "fcbb:bbbb:3:fe05::/64") && !sid(c, "SW3", "fcbb:bbbb:3:fe04::/64"),
    },
  ],
  solution: [
    { device: "SW1", shell: ['vtysh -c "show ip route vrf Vrf1"'] },
    { device: "SW3", shell: ["sudo counterpoll srv6 enable"] },
    { device: "PC1", shell: [`ping -c 3 ${PC2}`], waitMs: 10000 },
    { device: "SW3", shell: ["show srv6 stats", dt46("fe05")] },
    { device: "SW1", shell: [route("fe05")] },
    { device: "SW3", shell: [del("fe04")] },
  ],
  explanation:
    "A micro-SID is 16 bits of the destination address. SW2 finds its own number behind the block fcbb:bbbb, removes it and moves the rest forward, so the next address is fcbb:bbbb:3:fe05::. That matches the longer SID of SW3, which takes the IPv6 header off and looks the inner packet up in Vrf1. SW2 needs no route to the customer, only routes to the locators.\nThe order of the change matters: with the new SID in place before the route, no packet was lost.",
});

registerMission({
  id: "srv6-trouble-sid",
  labId: "srv6",
  kind: "troubleshoot",
  level: "advanced",
  title: "The other site does not answer",
  summary: `Since the maintenance on SW3 last night PC1 (10.1.0.10) cannot reach PC2 (${PC2}). All links are up and the switches reach each other over IPv6.`,
  inject(api) {
    const sw3 = api.deviceId("SW3");
    api.exec(sw3, del("fe04"));
    api.exec(sw3, dt46("fe40"));
  },
  objectives: [
    {
      id: "ping",
      title: "PC1 reaches PC2",
      hints: [
        "Which SIDs does SW1 use for 10.3.0.0/24? SW1: vtysh -c \"show ip route vrf Vrf1\"",
        "Each number behind fcbb:bbbb must be a SID of a switch. SW2 and SW3: sonic-db-cli APPL_DB keys 'SRV6_MY_SID_TABLE*'",
        "SW1 expects fe04 at SW3, and SW3 has another number. Correct SW3: SW1 is not the one that changed.",
        `SW3: ${del("fe40")}, then ${dt46("fe04")}`,
      ],
      check: (c) => c.ping("PC1", PC2),
    },
  ],
  topology: "PC1 10.1.0.10 — Ethernet0 SW1 Ethernet4 — Ethernet0 SW2 Ethernet4 — Ethernet4 SW3 Ethernet0 — PC2 10.3.0.10. Locators fcbb:bbbb:1::/48, fcbb:bbbb:2::/48 and fcbb:bbbb:3::/48.",
  expected: "SW1 puts packets to 10.3.0.0/24 into IPv6, SW3 takes them out in Vrf1, and the same in the other direction.",
  diagnostics: [
    { device: "PC1", shell: `ping -c 1 ${PC2}`, look: "No answer and no ICMP error: the packet is lost behind SW1.", shows: /100% packet loss/ },
    { device: "SW3", shell: "sonic-db-cli APPL_DB keys 'SRV6_MY_SID_TABLE*'", look: "Compare with the SID list of SW1 (there: vtysh -c 'show ip route vrf Vrf1', behind seg6). Is its last number among the SIDs of SW3?", shows: /fcbb:bbbb:3:fe40::/ },
  ],
  traceHint: "SW3 receives the packet for fcbb:bbbb:3:fe04:: and its uN SID moves the rest forward to fcbb:bbbb:fe04::. Nobody has a route to that address.",
  rootCause: "SW3 has its Vrf1 SID as fcbb:bbbb:3:fe40::/64. SW1 sends to fcbb:bbbb:3:fe04::.",
  solution: [{ device: "SW3", shell: [del("fe40"), dt46("fe04")], waitMs: 1000 }],
  explanation:
    "A SID is only a number until a switch has it in its table. fcbb:bbbb:3:fe04:: no longer matched the uDT46 entry of SW3, only its shorter uN entry, so SW3 treated fe04 as one more hop, moved it forward and found no route. The ICMPv6 error goes to the outer source, SW1, so PC1 sees nothing. The answers of PC2 were not affected: they use the SID of SW1.",
});
