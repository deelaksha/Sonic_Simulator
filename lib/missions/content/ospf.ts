/** Missions on the OSPF lab (lib/labs/ospf-lab.ts: S1/S2/S3 triangle, H1 ↔ H3, cost 4 per link). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";

const TOPOLOGY =
  "H1 192.168.1.10 - S1 (1.1.1.1) - S3 (3.3.3.3) - H3 192.168.3.10, and a longer way through S2 (2.2.2.2). All links are in area 0.";

/** Number of Full adjacencies in FRR's `show ip ospf neighbor` (state column "Full/…"). */
const fullNeighbors = (c: CheckCtx, sw: string) => (c.shell(sw, "show ip ospf neighbor").match(/\bFull\//g) ?? []).length;
const hasNeighbor = (c: CheckCtx, sw: string, rid: string) => new RegExp(`^${rid.replace(/\./g, "\\.")}\\s+\\d+\\s+Full/`, "m").test(c.shell(sw, "show ip ospf neighbor"));

registerMission({
  id: "ospf-cost-steering",
  labId: "ospf",
  kind: "mission",
  level: "beginner",
  title: "Steer traffic with OSPF cost",
  summary:
    "H1 reaches H3 over the direct S1–S3 link. Make S1 send traffic for 192.168.3.0/24 through S2 instead — without shutting any link — and keep the S1–S3 link as the backup.",
  objectives: [
    {
      id: "adjacencies",
      title: "On S1, list the OSPF neighbours and confirm both are Full",
      hints: ["Switches start in sonic-cli; `exit` to the Linux shell, where the FRR show commands live.", "show ip ospf neighbor"],
      check: (c) => c.typed("S1", /show ip ospf nei/) && fullNeighbors(c, "S1") === 2,
    },
    {
      id: "path",
      title: "Find the path H1 → H3 takes today",
      hints: ["Run traceroute from H1 to 192.168.3.10 — each hop is one router."],
      check: (c) => c.typed("H1", /traceroute\s+192\.168\.3\.10/),
    },
    {
      id: "via-s2",
      title: "S1 routes 192.168.3.0/24 via S2 (10.0.12.2) while S1–S3 stays Full",
      hints: [
        "OSPF picks the lowest total cost. Today: S1→S3 = 4 + 4, S1→S2→S3 = 4 + 4 + 4.",
        "Raise the cost of S1's link towards S3 (Ethernet1) above 8.",
        "sonic-cli → configure terminal → interface Ethernet 1 → ip ospf cost 100",
      ],
      check: (c) => c.route("S1", "192.168.3.0/24")?.nextHop === "10.0.12.2" && hasNeighbor(c, "S1", "3.3.3.3"),
    },
    {
      id: "reach",
      title: "H1 still reaches H3",
      check: (c) => c.ping("H1", "192.168.3.10"),
    },
  ],
  solution: [
    { device: "S1", shell: ["exit", "show ip ospf neighbor"] },
    { device: "H1", shell: ["traceroute 192.168.3.10"] },
    { device: "S1", klish: ["configure terminal", "interface Ethernet 1", "ip ospf cost 100", "end"], waitMs: 2000 },
  ],
  explanation:
    "OSPF installs the path with the lowest sum of interface costs. FRR's auto-cost gives a 25G link cost 4, so the direct S1→S3 path (8) beat S1→S2→S3 (12). With Ethernet1 at cost 100 the direct path costs 104, so SPF now prefers S2.\nThe adjacency to S3 is untouched: cost only changes route selection, so if the S1–S2 link fails S1 falls back to the direct link immediately.",
});

registerMission({
  id: "ospf-trouble-hello",
  labId: "ospf",
  kind: "troubleshoot",
  level: "beginner",
  title: "S1 and S2 stopped talking",
  summary:
    "After last night's change window, S1 and S2 are no longer OSPF neighbours. Traffic between the hosts still flows, but the fabric has lost its redundancy. Find out why and fix it without changing S1.",
  inject(api) {
    api.runCliScript(api.deviceId("S2"), ["configure terminal", "interface Ethernet 0", "ip ospf hello-interval 5", "end"]);
  },
  objectives: [
    {
      id: "adjacent",
      title: "S1 and S2 are Full OSPF neighbours again",
      hints: [
        "Compare the OSPF settings of the two ends of the link: show ip ospf interface Ethernet0 on S1 and on S2.",
        "Hello and dead intervals must match on both ends or the Hellos are ignored.",
      ],
      check: (c) => hasNeighbor(c, "S1", "2.2.2.2") && hasNeighbor(c, "S2", "1.1.1.1"),
    },
    {
      id: "redundant",
      title: "S2 learns H1's subnet (192.168.1.0/24) through OSPF",
      check: (c) => c.route("S2", "192.168.1.0/24")?.type === "ospf",
    },
  ],
  topology: TOPOLOGY,
  expected: "S1 and S2 are OSPF neighbours with state Full.",
  diagnostics: [
    { device: "S1", klish: "show ip ospf neighbor", look: "Only S3 is there. S2 (2.2.2.2) is missing.", shows: /^(?![\s\S]*2\.2\.2\.2)[\s\S]*3\.3\.3\.3/ },
    { device: "S2", klish: "show ip ospf interface Ethernet0", look: "Compare the line 'Timer intervals' with the same port on S1.", shows: /Hello 5s, Dead 20s/ },
  ],
  traceHint: "Capture in the Linux shell of S1 with `sudo tcpdump -i Ethernet0 -nn -v`. Both ends send Hello packets, but with different timers: 10s and 40s from S1, 5s and 20s from S2.",
  rootCause: "Ethernet0 on S2 sends a Hello every 5 seconds. S1 uses the default of 10 seconds.",
  solution: [{ device: "S2", klish: ["configure terminal", "interface Ethernet 0", "no ip ospf hello-interval", "end"], waitMs: 15000 }],
  explanation:
    "Two OSPF routers become neighbours only if their Hello and Dead times are the same (RFC 2328). Otherwise each ignores the Hello packets of the other, without an error message. The traffic took the way through S3, so users noticed nothing.",
});

registerMission({
  id: "ospf-trouble-passive",
  labId: "ospf",
  kind: "troubleshoot",
  level: "beginner",
  title: "H1 → H3 takes a detour",
  summary:
    "Since this morning, traceroute from H1 to H3 shows an extra hop through S2, although the direct S1–S3 link is up and error-free. Bring the traffic back onto the direct link. S1 is not to be changed, and the host-facing ports must stay silent towards the hosts.",
  inject(api) {
    api.runCliScript(api.deviceId("S3"), ["configure terminal", "router ospf", "passive-interface Ethernet0", "end"]);
  },
  objectives: [
    {
      id: "adjacent",
      title: "S1 and S3 are Full OSPF neighbours",
      hints: [
        "show ip ospf neighbor on S1: S3 (3.3.3.3) is missing; the link itself is up.",
        "show ip ospf interface Ethernet0 on S3 — look at the line under the timer intervals.",
        "'No Hellos (Passive interface)': on S3, router ospf → no passive-interface Ethernet0",
      ],
      check: (c) => hasNeighbor(c, "S1", "3.3.3.3") && hasNeighbor(c, "S3", "1.1.1.1"),
    },
    {
      id: "direct",
      title: "S1 routes 192.168.3.0/24 directly via S3 (10.0.13.2)",
      check: (c) => c.route("S1", "192.168.3.0/24")?.nextHop === "10.0.13.2",
    },
    {
      id: "hosts-passive",
      title: "S3's host port Ethernet2 is still passive",
      check: (c) => /No Hellos \(Passive interface\)/.test(c.shell("S3", "show ip ospf interface Ethernet2")),
    },
  ],
  topology: TOPOLOGY,
  expected: "S1 and S3 are OSPF neighbours, and traffic from H1 to H3 takes the direct link.",
  diagnostics: [
    { device: "H1", shell: "traceroute -n 192.168.3.10", look: "The packets go through S2 (10.0.12.2). The direct way has one hop less.", shows: /10\.0\.12\.2/ },
    { device: "S1", klish: "show ip ospf neighbor", look: "S3 (3.3.3.3) is missing, although the link is up.", shows: /^(?![\s\S]*3\.3\.3\.3)[\s\S]*2\.2\.2\.2/ },
    { device: "S3", klish: "show ip ospf interface Ethernet0", look: "Read the line under the timers.", shows: /No Hellos \(Passive interface\)/ },
  ],
  traceHint: "Capture in the Linux shell of S1 with `sudo tcpdump -i Ethernet1 -nn`. Only S1 (10.0.13.1) sends Hello packets. None come from S3.",
  rootCause: "Ethernet0 on S3, the link to S1, is a passive interface in OSPF.",
  solution: [{ device: "S3", klish: ["configure terminal", "router ospf", "no passive-interface Ethernet0", "end"], waitMs: 15000 }],
  explanation:
    "A passive interface is announced, but it sends and accepts no Hello packets, so it can have no neighbour. This is right for ports with hosts and wrong between switches. With the neighbour back, the direct way (cost 8) is better than the way through S2 (cost 12).",
});
