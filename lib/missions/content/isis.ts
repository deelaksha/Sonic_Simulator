/** Missions on the IS-IS lab (lib/labs/isis-lab.ts: S1–S4 ring, areas 49.0001 {S1,S2} and 49.0002 {S3,S4}). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { vtysh } from "../../labs/isis-lab";

/** An Up adjacency to `name` on `iface` in FRR's `show isis neighbor`. */
const isUp = (c: CheckCtx, sw: string, name: string, iface: string) => new RegExp(`^ ${name}\\s+${iface}\\s+\\d\\s+Up\\b`, "m").test(c.shell(sw, 'vtysh -c "show isis neighbor"'));

registerMission({
  id: "isis-join",
  labId: "isis",
  kind: "mission",
  level: "intermediate",
  title: "Bring S4 into the IS-IS ring",
  summary:
    "S4 was replaced: its cables and IP addresses are in place, but it has no IS-IS configuration, so the ring is open between S3 and S1. Configure IS-IS on S4: area 49.0002, system ID 0000.0000.0004, on Loopback0, Ethernet0 (to S3) and Ethernet1 (to S1). Both links are point-to-point.",
  inject(api) {
    const lines = ["configure terminal", "no router isis 1", ...["Loopback0", "Ethernet0", "Ethernet1"].flatMap((i) => [`interface ${i}`, "no ip router isis 1"]), "end"];
    const s4 = api.deviceId("S4");
    for (const cmd of ["exit", vtysh(lines), "sonic-cli"]) api.exec(s4, cmd);
  },
  objectives: [
    {
      id: "instance",
      title: "S4 runs IS-IS with NET 49.0002.0000.0000.0004.00",
      hints: [
        "IS-IS is not in sonic-cli. `exit` to the Linux shell and use vtysh; each -c is one line.",
        'vtysh -c "configure terminal" -c "router isis 1" -c "net 49.0002.0000.0000.0004.00"',
      ],
      check: (c) => /Net: 49\.0002\.0000\.0000\.0004\.00/.test(c.shell("S4", 'vtysh -c "show isis summary"')),
    },
    {
      id: "to-s3",
      title: "S4 and S3 have an adjacency that is Up",
      hints: [
        'vtysh -c "configure terminal" -c "interface Ethernet0" -c "ip router isis 1" -c "isis network point-to-point"',
        "A hello for a point-to-point circuit is ignored on a broadcast circuit: the network type must match at both ends.",
      ],
      check: (c) => isUp(c, "S4", "S3", "Ethernet0") && isUp(c, "S3", "S4", "Ethernet0"),
    },
    {
      id: "to-s1",
      title: "S4 and S1 have an adjacency that is Up, although they are in different areas",
      hints: ["The same two interface commands on Ethernet1. Between areas only level 2 comes up."],
      check: (c) => isUp(c, "S4", "S1", "Ethernet1") && isUp(c, "S1", "S4", "Ethernet1"),
    },
    {
      id: "loopback",
      title: "S2 learns S4's loopback 10.255.0.4/32 through IS-IS",
      hints: ["An interface is advertised only when it runs IS-IS: add `ip router isis 1` on Loopback0 too."],
      check: (c) => c.route("S2", "10.255.0.4/32")?.type === "isis",
    },
  ],
  solution: [
    {
      device: "S4",
      shell: [
        "exit",
        vtysh(["configure terminal", "router isis 1", "net 49.0002.0000.0000.0004.00"]),
        vtysh(["configure terminal", "interface Loopback0", "ip router isis 1"]),
        vtysh(["configure terminal", "interface Ethernet0", "ip router isis 1", "isis network point-to-point", "interface Ethernet1", "ip router isis 1", "isis network point-to-point"]),
      ],
      waitMs: 45000,
    },
  ],
  explanation:
    "IS-IS needs three things: an instance with a NET (area + system ID + 00), the instance on every interface that should form adjacencies or be advertised, and the same network type at both ends of a link. The NET carries the area, so there is no per-interface area as in OSPF.\nS3 and S4 share area 49.0002 and become neighbours at level 1 and 2; S1 is in 49.0001, so S1–S4 comes up at level 2 only. Level 2 is the backbone that carries routes between the areas.",
});

registerMission({
  id: "isis-trouble-mtu",
  labId: "isis",
  kind: "troubleshoot",
  level: "intermediate",
  title: "S2 and S3 never finish the handshake",
  summary:
    "After maintenance on S2, the adjacency between S2 and S3 does not come back. Ping between 10.0.23.1 and 10.0.23.2 works, and the IS-IS configuration of both switches was not touched. Find the cause and repair it on S2.",
  inject(api) {
    api.runCliScript(api.deviceId("S2"), ["configure terminal", "interface Ethernet 1", "mtu 1500", "shutdown", "no shutdown", "end"]);
  },
  objectives: [
    {
      id: "up",
      title: "S2 and S3 have an adjacency that is Up",
      hints: [
        'vtysh -c "show isis neighbor" on both: S3 hears S2 (Initializing), S2 does not list S3 at all. So one direction is lost.',
        "IS-IS pads its hellos to the interface MTU until the adjacency is up. tcpdump on S3: how long are the hellos it sends on Ethernet1?",
        "Compare `show interfaces status` on S2 and S3: the MTU of Ethernet1 differs.",
        "S2, sonic-cli: configure terminal → interface Ethernet 1 → no mtu",
      ],
      check: (c) => isUp(c, "S2", "S3", "Ethernet1") && isUp(c, "S3", "S2", "Ethernet1"),
    },
    {
      id: "route",
      title: "S2 reaches 192.168.3.0/24 directly through S3 (10.0.23.2)",
      check: (c) => c.route("S2", "192.168.3.0/24")?.nextHop === "10.0.23.2",
    },
  ],
  topology: "H1 192.168.1.10 - S1 - S2 - S3 - H3 192.168.3.10, and a second way from S1 to S3 through S4. The link S2 Ethernet1 (10.0.23.1) - S3 Ethernet1 (10.0.23.2) is point-to-point, level 2.",
  expected: "S2 and S3 each show the other in `show isis neighbor` with state Up on Ethernet1.",
  diagnostics: [
    { device: "S3", shell: 'vtysh -c "show isis neighbor"', look: "S3 hears S2, but S2 stays in Initializing: S2 never says that it hears S3.", shows: /^ S2\s+Ethernet1\s+\d\s+Initializing/m },
    { device: "S2", shell: 'vtysh -c "show isis neighbor"', look: "S2 has only S1. The hellos from S3 do not reach isisd.", shows: /^(?![^]*Ethernet1)[^]*Ethernet0/ },
    { device: "S2", klish: "show interface Ethernet 1", look: "Compare the MTU with the same port on S3.", shows: /MTU 1500/ },
  ],
  traceHint: "Capture in the Linux shell with `sudo tcpdump -i Ethernet1 -e -nn`. The hellos of S3 are 9114 bytes long, those of S2 1514 bytes.",
  rootCause: "The MTU of Ethernet1 on S2 is 1500. On S3 it is 9100.",
  solution: [{ device: "S2", klish: ["configure terminal", "interface Ethernet 1", "no mtu", "end"], waitMs: 45000 }],
  explanation:
    "S2's Ethernet1 had MTU 1500, S3's has 9100. While an adjacency is forming, FRR pads its hellos to the full interface MTU (ISO 10589 8.2.3). S3's 9100-byte hellos were too long for S2 and were dropped there, so S2 never saw S3, while S3 received S2's shorter hellos and stayed in Initializing. Small pings fit either MTU, which hides the problem.\nThat is the purpose of the padding: an MTU mismatch shows up as an adjacency that does not form, instead of as large LSPs and data packets that disappear later.",
});
