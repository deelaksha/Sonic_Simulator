/** Missions on the MCLAG lab (lib/labs/mclag-lab.ts: P1/P2 domain 10, peer-link Ethernet1, keepalive 10.0.0.0/30 on Ethernet2, S3 dual-homed via PortChannel1; H1 .11 on P1, H2 .12 on P2, H3 .13 on S3). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { mclagRuntime } from "../../protocols/mclag-daemon";
import { lacpRuntime } from "../../protocols/lacp-daemon";

const TOPOLOGY =
  "P1 and P2 are MCLAG peers: keepalive Ethernet2 (10.0.0.1 - 10.0.0.2), peer-link Ethernet1. S3 connects to both with PortChannel1. H1 192.168.10.11 on P1, H2 .12 on P2, H3 .13 on S3, all in VLAN 10.";

const session = (c: CheckCtx) => !!mclagRuntime(c.dev("P1"))?.session && !!mclagRuntime(c.dev("P2"))?.session;
/** S3 bundles both uplinks (one to each peer) into its PortChannel1. */
const dualHomed = (c: CheckCtx) => ["Ethernet0", "Ethernet1"].every((m) => lacpRuntime(c.dev("S3"))?.lags.PortChannel1?.ports[m]?.enabled);
const svi = (c: CheckCtx, sw: string, ip: string) => c.dev(sw).interfaces.find((i) => i.name === "Vlan10")?.ipv4.some((a) => a.address === ip) ?? false;

registerMission({
  id: "mclag-explore",
  labId: "mclag",
  kind: "mission",
  level: "intermediate",
  title: "One LAG, two switches",
  summary:
    "S3 sees P1 and P2 as a single LACP partner. Check the ICCP session and S3's bundle, then give both peers an address in VLAN 10 and show that an ARP entry learned on P1 is synchronised to P2.",
  objectives: [
    {
      id: "iccp",
      title: "On P1, confirm the MCLAG session is up",
      hints: ["KLISH `show mclag brief` — look at Role, Session Status and the MLAG interface state."],
      check: (c) => c.typed("P1", /show mclag brief/) && session(c),
    },
    {
      id: "s3-bundle",
      title: "On S3, confirm both uplinks are active in PortChannel1",
      hints: ["S3: `show PortChannel summary`. It works because P2 (Standby) advertises P1's system MAC in its LACPDUs."],
      check: (c) => c.typed("S3", /show (PortChannel summary|interfaces? portchannel)/i) && dualHomed(c),
    },
    {
      id: "arp-sync",
      title: "P1 Vlan10 = 192.168.10.1, P2 Vlan10 = 192.168.10.2, and P2 holds H1's ARP entry synced from P1",
      hints: [
        "On each peer: configure terminal → interface Vlan 10 → ip address 192.168.10.1/24 (P2: 192.168.10.2/24).",
        "Make P1 learn H1: from H1, ping -c 1 192.168.10.1.",
        "Check P2's `show ip arp`, or in the shell `mclagdctl dump arp -i 10` — R marks entries received from the peer.",
      ],
      check: (c) => svi(c, "P1", "192.168.10.1") && svi(c, "P2", "192.168.10.2") && !!mclagRuntime(c.dev("P2"))?.installedArps?.["192.168.10.11"],
    },
    {
      id: "reach",
      title: "H3 reaches both orphan hosts H1 and H2",
      check: (c) => c.ping("H3", "192.168.10.11") && c.ping("H3", "192.168.10.12"),
    },
  ],
  solution: [
    { device: "P1", shell: ["show mclag brief"] },
    { device: "S3", shell: ["show PortChannel summary"] },
    { device: "P1", klish: ["configure terminal", "interface Vlan 10", "ip address 192.168.10.1/24", "end"] },
    { device: "P2", klish: ["configure terminal", "interface Vlan 10", "ip address 192.168.10.2/24", "end"] },
    { device: "H1", shell: ["ping -c 1 192.168.10.1"] },
  ],
  explanation:
    "P1 and P2 run ICCP (RFC 7275) over TCP 8888 on the keepalive link. The Standby rewrites its PortChannel MAC to the Active's system ID, so S3 receives identical LACP actor information on both uplinks and aggregates them into one LAG.\nICCP also synchronises MACs and ARP entries: P1 learned H1 on Vlan10 and sent it to P2, which installed it (flag R) — so either peer can route for a host the other learned, without re-ARPing after a failover.",
});

registerMission({
  id: "mclag-trouble-session",
  labId: "mclag",
  kind: "troubleshoot",
  level: "intermediate",
  title: "S3's uplink LAG lost a leg",
  summary:
    "S3 is dual-homed to P1 and P2, but its PortChannel1 only uses one uplink — the other is up yet not bundled, so a failure of P1 would isolate H3. Restore the dual-homing.",
  inject(api) {
    api.runCliScript(api.deviceId("P2"), ["configure terminal", "mclag domain 10", "peer-ip 10.0.0.5", "end"]);
  },
  objectives: [
    {
      id: "session",
      title: "The MCLAG session is up on P1 and P2",
      hints: [
        "S3's second member is deselected because it sees two different LACP partners. Why would P2 stop presenting P1's system MAC? Check `show mclag brief` on both peers.",
        "Session Status is down. Compare Source/Peer Address on each side with the keepalive link addresses (10.0.0.1 and 10.0.0.2); `mclagdctl dump state -i 10` in the shell agrees.",
        "P2's peer address is wrong: mclag domain 10 → peer-ip 10.0.0.1",
      ],
      check: session,
    },
    {
      id: "dual-homed",
      title: "S3 bundles both uplinks in PortChannel1",
      check: dualHomed,
    },
  ],
  topology: TOPOLOGY,
  expected: "The MCLAG session between P1 (10.0.0.1) and P2 (10.0.0.2) is up, and S3 uses both ports of PortChannel1.",
  diagnostics: [
    { device: "S3", klish: "show PortChannel summary", look: "One uplink is (D). Its cable is good and its link is up.", shows: /Ethernet1\(D\)/ },
    { device: "P2", klish: "show mclag brief", look: "The session has no status. Compare Peer Address with the address of P1.", shows: /Peer Address +: 10\.0\.0\.5/ },
  ],
  traceHint: "Capture in the Linux shell of P2 with `sudo tcpdump -i Ethernet2 -nn`: P1 tries to open a TCP connection to port 8888 again and again, and P2 refuses it (flag R).",
  rootCause: "The peer address on P2 is 10.0.0.5. P1 has the address 10.0.0.1.",
  solution: [{ device: "P2", klish: ["configure terminal", "mclag domain 10", "peer-ip 10.0.0.1", "end"], waitMs: 5000 }],
  explanation:
    "P1 and P2 must talk to each other before they can act as one switch. Without the session, P2 uses its own MAC address in LACP. S3 then sees two different partners and uses only the cable to one of them. With the session up, P2 takes over the MAC address of P1, and S3 uses both cables.",
});

registerMission({
  id: "mclag-trouble-peer-link",
  labId: "mclag",
  kind: "troubleshoot",
  level: "advanced",
  title: "H1 and H2 cannot see each other",
  summary:
    "H1 (on P1) and H2 (on P2) can no longer reach each other, and H3 has lost some of its paths too. The MCLAG session and S3's LAG look healthy. Restore full reachability in VLAN 10.",
  inject(api) {
    const p2 = api.deviceId("P2");
    api.exec(p2, "exit");
    api.exec(p2, "sudo config vlan member del 10 Ethernet1");
    api.exec(p2, "sonic-cli");
  },
  objectives: [
    {
      id: "orphans",
      title: "H1 and H2 reach each other",
      hints: [
        "Traffic between the two orphan hosts can only cross the peer-link (Ethernet1). Is the peer-link forwarding VLAN 10 on both peers?",
        "Compare `show vlan brief` on P1 and P2.",
        "P2's peer-link left VLAN 10: interface Ethernet 1 → switchport access Vlan 10",
      ],
      check: (c) => c.ping("H1", "192.168.10.12") && c.ping("H2", "192.168.10.11"),
    },
    {
      id: "h3",
      title: "H3 reaches H1 and H2",
      check: (c) => c.ping("H3", "192.168.10.11") && c.ping("H3", "192.168.10.12"),
    },
    {
      id: "healthy",
      title: "MCLAG session up and S3 still dual-homed",
      check: (c) => session(c) && dualHomed(c),
    },
  ],
  topology: TOPOLOGY,
  expected: "H1, H2 and H3 reach each other in VLAN 10.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 192.168.10.12", look: "H1 gets no ARP reply from H2. H1 is only on P1 and H2 only on P2.", shows: /Destination Host Unreachable/ },
    { device: "P2", shell: "show vlan brief", look: "Which ports are in VLAN 10? Compare the list with P1.", shows: /^(?![\s\S]*Ethernet1 )[\s\S]*Ethernet3 / },
  ],
  traceHint: "The ARP request of H1 goes from P1 over the peer-link to P2 Ethernet1. P2 does not send it to H2.",
  rootCause: "Ethernet1 on P2, the peer-link, is not in VLAN 10.",
  solution: [{ device: "P2", klish: ["configure terminal", "interface Ethernet 1", "switchport access Vlan 10", "end"], waitMs: 2000 }],
  explanation:
    "The peer-link must carry every VLAN of the MCLAG. Hosts that are connected to only one peer need it, and so does H3 when its frames arrive at the other peer. The session runs over the keepalive link, so it stayed up and did not show the fault.",
});

registerMission({
  id: "mclag-trouble-keepalive",
  labId: "mclag",
  kind: "troubleshoot",
  level: "intermediate",
  title: "P1 and P2 no longer know each other",
  summary: "After work on the cables between P1 and P2, half of S3's uplink capacity is gone. The hosts still reach each other. The MCLAG settings on P1 and P2 were compared with the plan, and they are correct.",
  inject(api) {
    api.runCliScript(api.deviceId("P1"), ["configure terminal", "interface Ethernet 2", "shutdown", "end"]);
  },
  objectives: [
    {
      id: "session",
      title: "The MCLAG session is up on P1 and P2",
      hints: [
        "On P1: show mclag brief. Session Status is down. P1 and P2 talk over TCP between 10.0.0.1 and 10.0.0.2.",
        "Which port has the address 10.0.0.1, and is it up? On P1: show interface status",
        "The keepalive port of P1 is shut down: interface Ethernet 2, then: no shutdown",
      ],
      check: session,
    },
    { id: "dual-homed", title: "S3 bundles both uplinks in PortChannel1", check: dualHomed },
  ],
  topology: TOPOLOGY,
  expected: "The MCLAG session between P1 (10.0.0.1) and P2 (10.0.0.2) is up, and S3 uses both ports of PortChannel1.",
  diagnostics: [
    { device: "S3", klish: "show PortChannel summary", look: "One uplink is (D), so half of the capacity is gone.", shows: /Ethernet1\(D\)/ },
    { device: "P1", klish: "show mclag brief", look: "The peer-link is up, but the session has no status. The settings are right, so test the way to the peer.", shows: /Session Status +: *\n/ },
    { device: "P1", klish: "show interface status", look: "Find the port that has the address 10.0.0.1.", shows: /Ethernet2 .* down +admin-down/ },
  ],
  traceHint: "Capture in the Linux shell of S3 with `sudo tcpdump -i Ethernet0 -nn -v ether proto 0x8809`, then on Ethernet1. The partner has another System address on each port.",
  rootCause: "The keepalive port Ethernet2 on P1 is shut down.",
  solution: [{ device: "P1", klish: ["configure terminal", "interface Ethernet 2", "no shutdown", "end"], waitMs: 6000 }],
  explanation:
    "The peers check each other over the keepalive link. When nothing arrives for 30 seconds, the session goes down. P2 (the standby) then goes back to its own MAC address, so S3 sees two different partners and keeps only one cable. This is the safe choice when the peers do not know the state of each other. The peer-link still carried VLAN 10, so the hosts kept their connection.",
});

registerMission({
  id: "mclag-trouble-peer-link-down",
  labId: "mclag",
  kind: "troubleshoot",
  level: "intermediate",
  title: "Two switches, two islands",
  summary: "H1 (on P1) and H2 (on P2) cannot reach each other. S3 still uses both of its uplinks, and the MCLAG session between P1 and P2 is up.",
  inject(api) {
    api.runCliScript(api.deviceId("P1"), ["configure terminal", "interface Ethernet 1", "shutdown", "end"]);
  },
  objectives: [
    {
      id: "orphans",
      title: "H1 and H2 reach each other",
      hints: [
        "H1 is connected only to P1, and H2 only to P2. Which cable must their frames cross?",
        "On P1: show mclag brief. Look at the line Peer Link Status.",
        "The peer-link port of P1 is shut down: interface Ethernet 1, then: no shutdown",
      ],
      check: (c) => c.ping("H1", "192.168.10.12") && c.ping("H2", "192.168.10.11"),
    },
    { id: "h3", title: "H3 reaches H1 and H2", check: (c) => c.ping("H3", "192.168.10.11") && c.ping("H3", "192.168.10.12") },
    { id: "healthy", title: "The MCLAG session is up and S3 uses both uplinks", check: (c) => session(c) && dualHomed(c) },
  ],
  topology: TOPOLOGY,
  expected: "H1 and H2 reach each other over the peer-link between P1 and P2.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 192.168.10.12", look: "H1 gets no ARP reply from H2.", shows: /Destination Host Unreachable/ },
    { device: "P1", klish: "show mclag brief", look: "The session is up. Look at the status of the peer-link.", shows: /Peer Link Status +: down/ },
    { device: "P1", shell: "show interfaces status", look: "Is the port down because of the cable, or did somebody shut it down? Look at the column Admin.", shows: /Ethernet1 .* down +down/ },
  ],
  traceHint: "The ARP request of H1 goes from P1 only to S3. S3 does not send it to P2, because both cables belong to the same PortChannel.",
  rootCause: "The peer-link port Ethernet1 on P1 is shut down.",
  solution: [{ device: "P1", klish: ["configure terminal", "interface Ethernet 1", "no shutdown", "end"], waitMs: 3000 }],
  explanation:
    "H1 is connected only to P1 and H2 only to P2, so their frames must cross the peer-link. The session runs over another cable, the keepalive link. It stayed up, and S3 kept both uplinks. This is dangerous, because S3 may send a frame to the peer that cannot reach the destination. In a real network, build the peer-link from at least two cables.",
});
