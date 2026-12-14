/** Missions on the BGP lab (lib/labs/bgp-lab.ts: eBGP triangle S1 AS65001 / S2 AS65002 / S3 AS65003, H1 ↔ H3). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";

const TOPOLOGY =
  "H1 192.168.1.10 - S1 (AS 65001) - S3 (AS 65003) - H3 192.168.3.10, and a longer way through S2 (AS 65002).";

/** The neighbour's line in FRR's `show ip bgp summary` (empty string if absent). */
const summaryLine = (c: CheckCtx, sw: string, peer: string) =>
  c.shell(sw, "show ip bgp summary").split("\n").find((l) => l.startsWith(`${peer} `)) ?? "";
/** Established = the State/PfxRcd column holds a prefix count, not a state name. */
const established = (c: CheckCtx, sw: string, peer: string) => /\s\d+\s+\d+\s+N\/A$/.test(summaryLine(c, sw, peer));
const adminUp = (c: CheckCtx, dev: string, ifName: string) => c.dev(dev).interfaces.find((i) => i.name === ifName)?.adminState === "up";

registerMission({
  id: "bgp-drain-session",
  labId: "bgp",
  kind: "mission",
  level: "beginner",
  title: "Drain a BGP session for maintenance",
  summary:
    "The S1–S3 link needs maintenance tonight. Before the technician touches the cable, gracefully move H1 → H3 traffic off it by administratively shutting S1's BGP session to S3 — the link itself must stay up — and confirm BGP falls back to the path through AS 65002.",
  objectives: [
    {
      id: "sessions",
      title: "On S1, list the BGP neighbours and confirm both sessions are Established",
      hints: ["`exit` sonic-cli to reach the Linux shell, where FRR's show commands live.", "show ip bgp summary — an Established session shows a prefix count in State/PfxRcd."],
      check: (c) => c.typed("S1", /show ip bgp sum/) && established(c, "S1", "10.0.12.2") && established(c, "S1", "10.0.13.2"),
    },
    {
      id: "paths",
      title: "Look at the two paths S1 knows for 192.168.3.0/24",
      hints: ["show ip bgp 192.168.3.0/24 lists every path with its AS_PATH.", "The direct path (65003) is shorter than the one through S2 (65002 65003), so it wins."],
      check: (c) => c.typed("S1", /show ip bgp( ipv4 unicast)? 192\.168\.3\.0/),
    },
    {
      id: "drained",
      title: "S1's session to 10.0.13.2 is administratively down and 192.168.3.0/24 now goes via S2 — with both link ends still up",
      hints: [
        "Don't shut the interface: BGP has a per-neighbour shutdown that sends a Cease NOTIFICATION.",
        "sonic-cli → configure terminal → router bgp 65001 → neighbor 10.0.13.2 → shutdown",
      ],
      check: (c) =>
        /Idle \(Admin\)/.test(summaryLine(c, "S1", "10.0.13.2")) &&
        c.route("S1", "192.168.3.0/24")?.nextHop === "10.0.12.2" &&
        adminUp(c, "S1", "Ethernet1") &&
        adminUp(c, "S3", "Ethernet0"),
    },
    {
      id: "reach",
      title: "H1 still reaches H3",
      check: (c) => c.ping("H1", "192.168.3.10"),
    },
  ],
  solution: [
    { device: "S1", shell: ["exit", "show ip bgp summary", "show ip bgp 192.168.3.0/24"] },
    { device: "S1", klish: ["configure terminal", "router bgp 65001", "neighbor 10.0.13.2", "shutdown", "end"], waitMs: 3000 },
  ],
  explanation:
    "`neighbor … shutdown` sends a Cease/Administrative Shutdown NOTIFICATION (RFC 4486) and keeps the session Idle (Admin), so S3's routes learned over it are withdrawn at once. BGP then picks the only remaining path to 192.168.3.0/24, AS_PATH 65002 65003 via S2. Draining the session before pulling the cable avoids the blackhole you would get while the hold timer (180 s) waits to notice a silent failure; `no shutdown` brings it back after the maintenance.",
});

registerMission({
  id: "bgp-trouble-remote-as",
  labId: "bgp",
  kind: "troubleshoot",
  level: "intermediate",
  title: "S1–S3 BGP session will not come up",
  summary:
    "S3 was re-provisioned from a template this morning. Since then H1 → H3 traffic takes the long way through S2 and S1's BGP session to S3 refuses to establish. Restore the direct path. S1 is managed by another team — do not change it.",
  inject(api) {
    api.runCliScript(api.deviceId("S3"), ["configure terminal", "router bgp 65003", "neighbor 10.0.13.1", "remote-as 65011", "end"]);
  },
  objectives: [
    {
      id: "established",
      title: "The S1–S3 session is Established on both ends",
      hints: [
        "On S1: show ip bgp neighbors 10.0.13.2 — look at 'Last reset' to see what the peer complained about.",
        "'OPEN Message Error/Bad Peer AS' means one side expects a different AS than the other announces in its OPEN. Compare the AS column of show ip bgp summary on S3 with S1's local AS.",
        "On S3: router bgp 65003 → neighbor 10.0.13.1 → remote-as 65001",
      ],
      check: (c) => established(c, "S1", "10.0.13.2") && established(c, "S3", "10.0.13.1"),
    },
    {
      id: "direct",
      title: "S1 routes 192.168.3.0/24 directly via S3 (10.0.13.2)",
      check: (c) => c.route("S1", "192.168.3.0/24")?.nextHop === "10.0.13.2",
    },
    {
      id: "s1-untouched",
      title: "S1 still expects AS 65003 on that session",
      check: (c) => /^10\.0\.13\.2\s+4\s+65003\s/.test(summaryLine(c, "S1", "10.0.13.2")),
    },
  ],
  topology: TOPOLOGY,
  expected: "The BGP session S1 - S3 is established, and traffic from H1 to H3 takes the direct link.",
  diagnostics: [
    { device: "H1", shell: "traceroute -n 192.168.3.10", look: "The packets go through S2 (10.0.12.2). The direct way has one hop less.", shows: /10\.0\.12\.2/ },
    { device: "S1", klish: "show ip bgp neighbors 10.0.13.2", look: "Is the session established? Read the line 'Last reset'. It says what S3 did not like.", shows: /BGP state = (?!Established)[\s\S]*Bad Peer AS/ },
    { device: "S3", klish: "show ip bgp summary", look: "The column AS: which AS does S3 expect from 10.0.13.1?", shows: /10\.0\.13\.1 +4 +65011/ },
  ],
  traceHint: "Capture in the Linux shell of S1 with `sudo tcpdump -i Ethernet1 -nn -v port 179`: the TCP connection opens, both sides send OPEN, then one side sends a NOTIFICATION and closes it. This repeats.",
  rootCause: "S3 is configured with remote-as 65011 for its neighbour 10.0.13.1. S1 is in AS 65001.",
  solution: [{ device: "S3", klish: ["configure terminal", "router bgp 65003", "neighbor 10.0.13.1", "remote-as 65001", "end"], waitMs: 5000 }],
  explanation:
    "Each side says its own AS number in the OPEN message. If it is not the configured one, the other side must refuse the session with 'Bad Peer AS' (RFC 4271). S1 then used the longer way through AS 65002. With the right number the session comes up, and the shorter AS path wins again.",
});

registerMission({
  id: "bgp-trouble-network",
  labId: "bgp",
  kind: "troubleshoot",
  level: "beginner",
  title: "H3's subnet vanished from the network",
  summary:
    "Nobody can reach H3 (192.168.3.10) from H1 any more, although every BGP session in the triangle shows Established. Make H3's subnet reachable again.",
  inject(api) {
    api.runCliScript(api.deviceId("S3"), ["configure terminal", "router bgp 65003", "address-family ipv4 unicast", "no network 192.168.3.0/24", "end"]);
  },
  objectives: [
    {
      id: "learned",
      title: "S1 learns 192.168.3.0/24 through BGP",
      hints: [
        "On S1: show ip bgp — which prefixes are in the table? On S2 too?",
        "If nobody has the route, look at its origin: on S3, show ip bgp lists locally originated prefixes with Next Hop 0.0.0.0.",
        "BGP only originates what `network` (or redistribute) tells it: on S3, router bgp 65003 → address-family ipv4 unicast → network 192.168.3.0/24",
      ],
      check: (c) => c.route("S1", "192.168.3.0/24")?.type === "bgp",
    },
    {
      id: "reach",
      title: "H1 reaches H3",
      check: (c) => c.ping("H1", "192.168.3.10"),
    },
  ],
  topology: TOPOLOGY,
  expected: "All BGP sessions are established, every switch has a route to 192.168.3.0/24, and H1 reaches H3.",
  diagnostics: [
    { device: "S1", klish: "show ip bgp summary", look: "The sessions are up. The last numbers show how many networks came from each neighbour.", shows: /10\.0\.13\.2 .* 0 +1 N\/A/ },
    { device: "S1", klish: "show ip bgp", look: "Is the network of H3 in the table?", shows: /Displayed 1 routes/ },
    { device: "S3", klish: "show ip bgp", look: "A network that S3 announces itself has the next hop 0.0.0.0.", shows: /Displayed 1 routes/ },
  ],
  traceHint: "The echo request ends at the first switch: 'S1: no route to 192.168.3.10', and S1 sends an ICMP error to H1.",
  rootCause: "S3 no longer has the line `network 192.168.3.0/24` in its BGP configuration.",
  solution: [{ device: "S3", klish: ["configure terminal", "router bgp 65003", "address-family ipv4 unicast", "network 192.168.3.0/24", "end"], waitMs: 3000 }],
  explanation:
    "An established session only means that the two routers talk. BGP announces a network only if it is told to, with `network` or `redistribute`. With the line back in place, S3 sends an UPDATE, and S1 and S2 install the route.",
});
