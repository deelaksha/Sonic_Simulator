/** Missions on the switching and routing lab (lib/labs/lan-lab.ts). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { normalizeMac } from "../../models/mac";
import { peekCollector } from "../../sflow/collector";
import { decodeDatagram } from "../../sflow/datagram";
import { sflowSessions } from "../../sflow/agent";

const TOPOLOGY =
  "SW1 has H1 10.0.10.11 (VLAN 10) and H2 10.0.20.12 (VLAN 20), and is the gateway of both (10.0.10.1, 10.0.20.1). Trunk to SW2 with H3 10.0.10.13 and H4 (DHCP). SW1 Ethernet3 10.0.0.1 - CORE 10.0.0.2 - SRV 10.0.50.10 and TIME 10.0.60.10.";

const macOf = (c: CheckCtx, host: string) => c.dev(host).interfaces[0].mac;
/** Port and VLAN in which a switch has learned a host's MAC address. */
const learnedOn = (c: CheckCtx, sw: string, host: string) => {
  const e = c.dev(sw).macTable.find((m) => normalizeMac(m.mac) === normalizeMac(macOf(c, host)));
  return e && c.dev(sw).interfaces.find((i) => i.id === e.interfaceId)?.name;
};
/** Flow samples from SW1 Ethernet0 that SRV's collector received, taken at 1 in `rate`. */
const samplesAt = (c: CheckCtx, rate: number) =>
  (peekCollector(c.dev("SRV"))?.recent ?? []).flatMap((d) => decodeDatagram(d.bytes).samples).filter((s) => s.kind === "flow" && s.dsIndex === 1 && s.samplingRate === rate).length;
/** H1 may still remember the old path MTU, so the copy forgets it first. */
const bigPing = (c: CheckCtx) => / 0% packet loss/.test(c.shell("H1", "ip route flush cache && ping -c 1 -M do -s 1472 10.0.50.10"));

registerMission({
  id: "lan-mac-learning",
  labId: "lan",
  kind: "mission",
  level: "beginner",
  title: "How a switch learns",
  summary: "A cable alone teaches a switch nothing: it learns a host's MAC address from the first frame the host sends. Look at the empty MAC table, let H1 talk to H3, and find both hosts in the tables.",
  objectives: [
    {
      id: "before",
      title: "Look at the MAC table of SW1",
      hints: ["KLISH on SW1: show mac address-table", "In the Linux shell (type `exit` first): show mac"],
      check: (c) => c.typed("SW1", /show mac/),
    },
    {
      id: "talk",
      title: "H1 (10.0.10.11) talks to H3 (10.0.10.13)",
      hints: ["On H1: ping 10.0.10.13"],
      check: (c) => c.typed("H1", /ping .*10\.0\.10\.13/) && learnedOn(c, "SW1", "H1") === "Ethernet0",
    },
    {
      id: "far",
      title: "SW2 has learned H1 on the trunk and H3 on its own port",
      hints: ["On SW2: show mac address-table. H1 is not connected to SW2: which port does SW2 send its frames to?"],
      check: (c) => c.typed("SW2", /show mac/) && learnedOn(c, "SW2", "H1") === "Ethernet2" && learnedOn(c, "SW2", "H3") === "Ethernet0",
    },
  ],
  solution: [
    { device: "SW1", shell: ["show mac address-table"] },
    { device: "H1", shell: ["ping -c 1 10.0.10.13"] },
    { device: "SW2", shell: ["show mac address-table"] },
  ],
  explanation:
    "A switch writes the source MAC address of every frame it receives into its table, with the VLAN and the ingress port. H1's first frame was a broadcast (who has 10.0.10.13?), so both switches flooded it in VLAN 10 and learned H1 on the way. H3's answer was sent to H1's address: each switch already knew the port and sent it there only. To SW2, H1 lives behind the trunk port Ethernet2.",
});

registerMission({
  id: "lan-sflow",
  labId: "lan",
  kind: "mission",
  level: "intermediate",
  title: "Measure the traffic with sFlow",
  summary: "SRV (10.0.50.10) runs an sFlow collector. Make SW1 sample the traffic H1 sends and export the samples to SRV, then send enough packets for samples to arrive.",
  objectives: [
    {
      id: "agent",
      title: "sFlow is on at SW1, with SRV as the collector",
      hints: ["configure terminal, then: sflow enable, and: sflow collector 10.0.50.10 6343", "Check with: show sflow"],
      check: (c) => /Admin State:\s+up[\s\S]*10\.0\.50\.10/.test(c.shell("SW1", "show sflow")),
    },
    {
      id: "rate",
      title: "Ethernet0 samples one packet in 256",
      hints: ["interface Ethernet 0, then: sflow sampling-rate 256"],
      check: (c) => /Ethernet0\s*\|\s*up\s*\|\s*256\b/.test(c.shell("SW1", "show sflow interface")),
    },
    {
      id: "samples",
      title: "The collector has received flow samples",
      hints: [
        "Sampling is random: 1 in 256 packets on average. A few pings are not enough.",
        "On SRV: iperf3 -s. Then on H1: iperf3 -c 10.0.50.10 -u -b 10M -t 5",
        "Nothing arrives? On SW1's Linux shell: sudo tcpdump -i Ethernet3 -nn port 6343",
      ],
      check: (c) => (peekCollector(c.dev("SRV"))?.flowSamples ?? 0) > 0,
    },
  ],
  solution: [
    { device: "SW1", klish: ["configure terminal", "sflow enable", "sflow collector 10.0.50.10 6343", "interface Ethernet 0", "sflow sampling-rate 256", "end"] },
    { device: "SRV", shell: ["iperf3 -s"] },
    { device: "H1", shell: ["iperf3 -c 10.0.50.10 -u -b 10M -t 5"], waitMs: 15000 },
  ],
  explanation:
    "The chip copies the header of about one packet in 256 to the CPU, where the sFlow agent packs the samples into UDP datagrams for the collector. Each sample carries the rate, so the collector can multiply: 10 samples at 1 in 256 stand for about 2560 packets. The datagrams are ordinary IP packets, so the collector must be reachable from the switch, here over the static route to 10.0.50.0/24.",
});

registerMission({
  id: "lan-trouble-trunk",
  labId: "lan",
  kind: "troubleshoot",
  level: "beginner",
  title: "VLAN 10 stops at the trunk",
  summary: "H1 (10.0.10.11) can no longer reach H3 (10.0.10.13) on the other switch. Hosts in VLAN 20 are not affected, and all links are up.",
  inject(api) {
    api.runCliScript(api.deviceId("SW2"), ["configure terminal", "interface Ethernet 2", "no switchport trunk allowed Vlan 10", "end"]);
  },
  objectives: [
    {
      id: "reach",
      title: "H1 reaches H3",
      hints: [
        "Both hosts are in VLAN 10 and in one subnet, so no router is involved. Which ports must carry VLAN 10 between them?",
        "Compare `show Vlan` on SW1 and SW2. Open the dropped frame in the activity list: it names the port and the VLAN.",
        "SW2's Ethernet2 does not allow VLAN 10: interface Ethernet 2, then: switchport trunk allowed Vlan add 10",
      ],
      check: (c) => c.ping("H1", "10.0.10.13"),
    },
    { id: "vlan20", title: "The trunk still carries VLAN 20", check: (c) => c.dev("SW2").interfaces.find((i) => i.name === "Ethernet2")!.vlan.allowedVlans.includes(20) },
  ],
  topology: TOPOLOGY,
  expected: "H1 reaches H3 in VLAN 10, over the trunk between SW1 and SW2.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 10.0.10.13", look: "H1 gets no ARP reply from H3, although both are in the same subnet.", shows: /Destination Host Unreachable/ },
    { device: "SW2", klish: "show Vlan", look: "T marks a trunk port. Is Ethernet2 in the list of VLAN 10, as it is for VLAN 20?", shows: /^(?![\s\S]*Vlan10 +Up +T +Ethernet2)[\s\S]*Vlan20 +Up +T +Ethernet2/ },
  ],
  traceHint: "SW1 sends the ARP request of H1 to SW2 with VLAN tag 10. There it ends: 'dropped frame on Ethernet2 (VLAN 10 not allowed on trunk)'.",
  rootCause: "VLAN 10 is not in the allowed list of Ethernet2 on SW2, the trunk to SW1.",
  solution: [{ device: "SW2", klish: ["configure terminal", "interface Ethernet 2", "switchport trunk allowed Vlan add 10", "end"] }],
  explanation:
    "A VLAN must be allowed on both ends of a trunk. If it is missing on one end, there is no error on the link: only this VLAN is silent, and all others work.",
});

registerMission({
  id: "lan-trouble-gateway",
  labId: "lan",
  kind: "troubleshoot",
  level: "beginner",
  title: "H2 only sees its own subnet",
  summary: "H2 (10.0.20.12) can ping its gateway 10.0.20.1, but nothing outside VLAN 20: not H1 and not the server. Other hosts are fine.",
  inject(api) {
    api.setDefaultGateway(api.deviceId("H2"), "10.0.20.254");
  },
  objectives: [
    {
      id: "reach",
      title: "H2 reaches H1 (10.0.10.11) and SRV (10.0.50.10)",
      hints: [
        "For another subnet H2 does not look for the destination's MAC address. Whose MAC address does it ask for? Run ping and then `ip neigh` on H2.",
        "`ip route` on H2 shows the default gateway. Does any device own that address?",
        "On H2: ip route del default, then: ip route add default via 10.0.20.1",
      ],
      check: (c) => c.ping("H2", "10.0.10.11") && c.ping("H2", "10.0.50.10"),
    },
  ],
  topology: TOPOLOGY,
  expected: "H2 reaches hosts outside its subnet through its gateway 10.0.20.1.",
  diagnostics: [
    { device: "H2", shell: "ping -c 1 10.0.50.10", look: "Read for which address the ARP request got no answer.", shows: /10\.0\.20\.254 → INCOMPLETE/ },
    { device: "H2", shell: "ip route", look: "Compare the default route with the address of SW1 in VLAN 20.", shows: /default via 10\.0\.20\.254/ },
  ],
  traceHint: "H2 sends an ARP request for 10.0.20.254, not for 10.0.50.10. It goes to all ports of VLAN 20 and nobody answers.",
  rootCause: "The default gateway of H2 is 10.0.20.254. No device has this address.",
  solution: [{ device: "H2", shell: ["ip route del default", "ip route add default via 10.0.20.1"] }],
  explanation:
    "For a destination in another subnet a host asks for the MAC address of its gateway and sends the packet there. Without an answer the packet never leaves the host. Traffic inside the subnet does not need the gateway, so it kept working.",
});

registerMission({
  id: "lan-trouble-return-route",
  labId: "lan",
  kind: "troubleshoot",
  level: "intermediate",
  title: "The server answers only half the office",
  summary: "Hosts in VLAN 10 reach the server SRV (10.0.50.10). Hosts in VLAN 20 do not, although SW1 has a route to the server.",
  inject(api) {
    api.runCliScript(api.deviceId("CORE"), ["configure terminal", "no ip route 10.0.20.0/24 10.0.0.1", "end"]);
  },
  objectives: [
    {
      id: "reach",
      title: "H2 reaches SRV",
      hints: [
        "A ping needs a route in both directions. Run `sudo tcpdump -i eth0 -nn icmp` on SRV while H2 pings: does the request arrive?",
        "SRV answers through its gateway CORE. Look at `show ip route` on CORE: where would it send a packet for 10.0.20.12?",
        "CORE has no route to 10.0.20.0/24: ip route 10.0.20.0/24 10.0.0.1",
      ],
      check: (c) => c.ping("H2", "10.0.50.10"),
    },
  ],
  topology: TOPOLOGY,
  expected: "H2 reaches SRV, and the replies of SRV come back over CORE and SW1.",
  diagnostics: [
    { device: "H2", shell: "ping -c 1 10.0.50.10", look: "A timeout, not an error: the request may have arrived.", shows: /Request timeout/ },
    { device: "CORE", klish: "show ip route", look: "CORE must send the reply to 10.0.20.12. Look for a line for VLAN 20, like the one for VLAN 10.", shows: /^(?![\s\S]*10\.0\.20\.0\/24)[\s\S]*10\.0\.10\.0\/24/ },
  ],
  traceHint: "The echo request reaches SRV and SRV answers. The reply ends at CORE: 'no route to 10.0.20.12'.",
  rootCause: "CORE has no route back to VLAN 20 (10.0.20.0/24).",
  solution: [{ device: "CORE", klish: ["configure terminal", "ip route 10.0.20.0/24 10.0.0.1", "end"] }],
  explanation:
    "Each router decides alone, and for each direction anew. The way there can work while the way back is missing. When a ping fails, first find out which of the two is lost: the request or the reply.",
});

registerMission({
  id: "lan-trouble-relay",
  labId: "lan",
  kind: "troubleshoot",
  level: "intermediate",
  title: "H4 gets no address",
  summary: "`dhclient` on H4 (VLAN 20) finds no server. The DHCP server SRV is in another subnet, and SW1 should relay the requests to it.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), ["configure terminal", "interface Vlan 20", "no ip dhcp-relay 10.0.50.10", "ip dhcp-relay 10.0.50.99", "end"]);
  },
  objectives: [
    {
      id: "lease",
      title: "H4 has an address from 10.0.20.0/24",
      hints: [
        "A DHCP discover is a broadcast, and a router does not forward broadcasts. Something in VLAN 20 must pass it on as a unicast.",
        "On SW1: show ip dhcp-relay brief. Is that the address of SRV?",
        "interface Vlan 20, then: no ip dhcp-relay 10.0.50.99, then: ip dhcp-relay 10.0.50.10. Run `dhclient` on H4 again.",
      ],
      check: (c) => /^10\.0\.20\./.test(c.dev("H4").interfaces[0].ipv4[0]?.address ?? "") && c.ping("H4", "10.0.50.10"),
    },
  ],
  topology: TOPOLOGY,
  expected: "H4 gets an address in 10.0.20.0/24 from SRV (10.0.50.10).",
  diagnostics: [
    { device: "H4", shell: "dhclient", look: "No offer arrives.", shows: /no DHCPOFFERS received/ },
    { device: "SW1", klish: "show ip dhcp-relay brief", look: "Compare the address with the address of SRV.", shows: /Vlan20 +10\.0\.50\.99/ },
  ],
  traceHint: "SW1 takes the DISCOVER of H4 and sends it on as a unicast packet to 10.0.50.99. CORE gets no ARP reply for this address: 'could not forward to 10.0.50.99'.",
  rootCause: "The DHCP relay on Vlan20 sends the requests to 10.0.50.99. The server has the address 10.0.50.10.",
  solution: [
    { device: "SW1", klish: ["configure terminal", "interface Vlan 20", "no ip dhcp-relay 10.0.50.99", "ip dhcp-relay 10.0.50.10", "end"] },
    { device: "H4", shell: ["dhclient"] },
  ],
  explanation:
    "A router does not pass on broadcasts. The relay takes the broadcast of the client, adds its own address in VLAN 20 (giaddr 10.0.20.1) and sends it to the server. From giaddr the server knows for which subnet it must give an address.",
});

registerMission({
  id: "lan-trouble-mtu",
  labId: "lan",
  kind: "troubleshoot",
  level: "advanced",
  title: "Small packets pass, large ones do not",
  summary: "H1 can ping SRV (10.0.50.10), but transfers of larger data stall. `ping -M do -s 1472 10.0.50.10` fails.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), ["configure terminal", "interface Ethernet 3", "mtu 1400", "end"]);
  },
  objectives: [
    {
      id: "full-size",
      title: "A full-size packet (1500 bytes) from H1 reaches SRV without fragmentation",
      hints: [
        "1472 bytes of data + 8 (ICMP) + 20 (IP) = 1500 bytes. The option -M do forbids fragmentation, so a router must drop what does not fit. Which router reports the error?",
        "Compare the MTU of the links on the path: `show interfaces status` in the Linux shell of SW1 and CORE.",
        "SW1's Ethernet3 has MTU 1400: interface Ethernet 3, then: no mtu. H1 remembers the small MTU for your own pings until you run: ip route flush cache",
      ],
      check: bigPing,
    },
  ],
  topology: TOPOLOGY,
  expected: "A packet of 1500 bytes goes from H1 to SRV without being split.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 -M do -s 1472 10.0.50.10", look: "Which router sends the error, and which MTU does it name? After the first try H1 remembers the value.", shows: /mtu ?= ?1400/ },
    { device: "SW1", shell: "show interfaces status", look: "Compare the column MTU of the ports on the way to SRV.", shows: /Ethernet3 .* 1400 / },
  ],
  traceHint: "The echo request ends at SW1: 'does not fit MTU 1400 of Ethernet3 and may not be fragmented (DF)'. SW1 answers H1 with the ICMP message 'fragmentation needed'.",
  rootCause: "Ethernet3 on SW1 has an MTU of 1400 bytes.",
  solution: [{ device: "SW1", klish: ["configure terminal", "interface Ethernet 3", "no mtu", "end"] }, { device: "H1", shell: ["ip route flush cache"] }],
  explanation:
    "Small packets fit, so a simple ping works. A packet that is too large and may not be split is dropped, and the router tells the sender which size fits. The sender then uses smaller packets for this destination. H1 still remembers 1400 after the repair: `ip route flush cache` makes it forget. If a firewall blocks the ICMP message, large transfers simply hang.",
});

registerMission({
  id: "lan-trouble-mask",
  labId: "lan",
  kind: "troubleshoot",
  level: "beginner",
  title: "H1 is lonely outside VLAN 10",
  summary: "H1 (10.0.10.11) got a new network card, and its address was typed in by hand. It reaches H3 and its gateway 10.0.10.1, but not H2 (10.0.20.12) and not the server (10.0.50.10). Other hosts are fine.",
  inject(api) {
    const h1 = api.deviceId("H1");
    for (const cmd of ["ip addr del 10.0.10.11/24 dev eth0", "ip addr add 10.0.10.11/16 dev eth0"]) api.exec(h1, cmd);
  },
  objectives: [
    {
      id: "reach",
      title: "H1 reaches H2 (10.0.20.12) and SRV (10.0.50.10)",
      hints: [
        "A host first asks: is this address in my own subnet? If yes, it sends an ARP request for the address itself. If no, it uses its gateway.",
        "Ping 10.0.20.12 from H1, then run `ip neigh`. For which address did H1 ask? Then look at the prefix length in `ip addr`.",
        "On H1: ip addr del 10.0.10.11/16 dev eth0, then: ip addr add 10.0.10.11/24 dev eth0",
      ],
      check: (c) => c.ping("H1", "10.0.20.12") && c.ping("H1", "10.0.50.10"),
    },
    { id: "local", title: "H1 still reaches H3 (10.0.10.13)", check: (c) => c.ping("H1", "10.0.10.13") },
  ],
  topology: TOPOLOGY,
  expected: "H1 sends packets for other subnets to its gateway 10.0.10.1 and reaches H2 and SRV.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 10.0.20.12", look: "For which address did H1 send an ARP request? H2 is in another subnet.", shows: /10\.0\.20\.12 → INCOMPLETE/ },
    { device: "H1", shell: "ip addr", look: "Look at the prefix length and compare it with the subnet of VLAN 10.", shows: /10\.0\.10\.11\/16/ },
  ],
  traceHint: "H1 sends an ARP request for 10.0.20.12 itself. It goes to all ports of VLAN 10, but H2 is in VLAN 20 and never sees it.",
  rootCause: "H1 has the prefix length /16. The subnet of VLAN 10 is 10.0.10.0/24.",
  solution: [{ device: "H1", shell: ["ip addr del 10.0.10.11/16 dev eth0", "ip addr add 10.0.10.11/24 dev eth0"] }],
  explanation:
    "With /16 H1 thinks that all addresses from 10.0.0.0 to 10.0.255.255 are in its own subnet, so it asks for them directly and does not use the gateway. Its own subnet still works, and that makes this mistake hard to see. With /24, H1 sends everything outside 10.0.10.x to 10.0.10.1.",
});

registerMission({
  id: "lan-trouble-route",
  labId: "lan",
  kind: "troubleshoot",
  level: "beginner",
  title: "Nobody reaches the server",
  summary: "No host in the office reaches SRV (10.0.50.10) any more. Traffic inside the office works, also between VLAN 10 and VLAN 20. The link from SW1 to CORE is up.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), ["configure terminal", "no ip route 10.0.50.0/24 10.0.0.2", "end"]);
  },
  objectives: [
    {
      id: "reach",
      title: "H1 and H2 reach SRV",
      hints: [
        "Run ping 10.0.50.10 on H1. Who sends the error message, and what does it say?",
        "Look for a route to 10.0.50.10 on that device: show ip route",
        "SW1 has no route to 10.0.50.0/24: ip route 10.0.50.0/24 10.0.0.2",
      ],
      check: (c) => c.ping("H1", "10.0.50.10") && c.ping("H2", "10.0.50.10"),
    },
  ],
  topology: TOPOLOGY,
  expected: "SW1 sends packets for 10.0.50.0/24 to CORE (10.0.0.2), and H1 and H2 reach SRV.",
  diagnostics: [
    { device: "H1", shell: "ping -c 1 10.0.50.10", look: "The error comes from 10.0.10.1. A router that answers 'Net Unreachable' has no route.", shows: /From 10\.0\.10\.1 .*Destination Net Unreachable/ },
    { device: "SW1", klish: "show ip route", look: "Is there a line for 10.0.50.0/24? Compare with 10.0.60.0/24, which is also behind CORE.", shows: /^(?![\s\S]*10\.0\.50\.0\/24)[\s\S]*10\.0\.60\.0\/24/ },
  ],
  traceHint: "The echo request ends at SW1: 'no route to 10.0.50.10', and SW1 sends an ICMP error back to H1. Nothing goes out of Ethernet3.",
  rootCause: "SW1 has no route to 10.0.50.0/24.",
  solution: [{ device: "SW1", klish: ["configure terminal", "ip route 10.0.50.0/24 10.0.0.2", "end"] }],
  explanation:
    "A router can only send a packet on if its routing table has a line for the destination. SW1 is not connected to 10.0.50.0/24 and has no default route, so it needs a static route with CORE as the next hop. The other direction is separate: CORE needs its own routes back to the office.",
});

registerMission({
  id: "lan-trouble-ntp",
  labId: "lan",
  kind: "troubleshoot",
  level: "beginner",
  title: "The clock of SW1 runs free",
  summary: "The log lines of SW1 have the wrong time. SW1 should take its time from the NTP server TIME (10.0.60.10), but it is not synchronised. TIME itself works.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), ["configure terminal", "no ntp server 10.0.60.10", "ntp server 10.0.60.11", "end"]);
  },
  objectives: [
    {
      id: "synced",
      title: "SW1 is synchronised with an NTP server",
      hints: [
        "On SW1: show ntp associations. A star marks the server in use. Reach 0 means that no answer has arrived.",
        "Which address does SW1 ask? Ping it from SW1.",
        "The address is wrong: no ntp server 10.0.60.11, then: ntp server 10.0.60.10",
      ],
      check: (c) => /^\*/m.test(c.shell("SW1", "show ntp associations")),
    },
  ],
  topology: TOPOLOGY,
  expected: "SW1 is synchronised with TIME (10.0.60.10): the line in `show ntp associations` starts with a star.",
  diagnostics: [
    { device: "SW1", klish: "show ntp associations", look: "No star, the state .INIT. and reach 0: the server has never answered.", shows: /10\.0\.60\.11 +\.INIT\. +16 .* 0 / },
    { device: "SW1", shell: "ping -c 1 10.0.60.11", look: "Does anybody have the address that SW1 asks?" },
  ],
  traceHint: "Capture in the Linux shell of CORE with `sudo tcpdump -i Ethernet2 -nn`, then run `show ntp associations` on SW1. CORE asks with ARP for 10.0.60.11 and gets no answer.",
  rootCause: "SW1 uses the NTP server 10.0.60.11. The server TIME has the address 10.0.60.10.",
  solution: [{ device: "SW1", klish: ["configure terminal", "no ntp server 10.0.60.11", "ntp server 10.0.60.10", "end"] }],
  explanation:
    "NTP runs over UDP, so a wrong address gives no error, only silence. The column reach shows the last eight polls: 0 means no answer at all, 377 means that all were answered. With the right address SW1 gets the time (stratum 2) and marks the server with a star.",
});

registerMission({
  id: "lan-trouble-sflow-collector",
  labId: "lan",
  kind: "troubleshoot",
  level: "intermediate",
  title: "The sFlow collector stays empty",
  summary: "SW1 samples the traffic of H1 and H2 and should send the samples to the collector on SRV (10.0.50.10, UDP port 6343). The collector shows nothing, also while H1 sends a lot of data. An iperf3 server runs on SRV for tests.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), [
      "configure terminal", "sflow enable", "sflow collector 10.0.50.110 6343",
      "interface Ethernet 0", "sflow sampling-rate 256", "exit", "interface Ethernet 1", "sflow sampling-rate 256", "end",
    ]);
    api.exec(api.deviceId("SRV"), "iperf3 -s");
  },
  objectives: [
    {
      id: "samples",
      title: "The collector on SRV receives flow samples",
      hints: [
        "Make traffic first. On H1: iperf3 -c 10.0.50.10 -u -b 10M -t 5",
        "Does SW1 send the samples, and where to? On SW1: show sflow. In its Linux shell: sudo tcpdump -i Ethernet3 -nn port 6343",
        "The collector address is wrong: no sflow collector 10.0.50.110, then: sflow collector 10.0.50.10 6343. Then send traffic again.",
      ],
      check: (c) => (peekCollector(c.dev("SRV"))?.flowSamples ?? 0) > 0,
    },
  ],
  topology: TOPOLOGY,
  expected: "SW1 samples packets on Ethernet0 and Ethernet1 and sends the samples to the collector 10.0.50.10, UDP port 6343.",
  diagnostics: [
    { device: "SW1", klish: "show sflow", look: "Compare the address of the collector with the address of SRV.", shows: /IP addr: 10\.0\.50\.110/ },
    { device: "SW1", shell: "ping -c 1 10.0.50.110", look: "Does anybody have this address?" },
  ],
  traceHint: "Capture in the Linux shell of SW1 with `sudo tcpdump -i Ethernet3 -nn port 6343` while H1 sends data. The sFlow packets leave SW1, but their destination is 10.0.50.110.",
  rootCause: "SW1 sends its samples to 10.0.50.110. The collector runs on SRV, 10.0.50.10.",
  solution: [
    { device: "SW1", klish: ["configure terminal", "no sflow collector 10.0.50.110", "sflow collector 10.0.50.10 6343", "end"] },
    { device: "H1", shell: ["iperf3 -c 10.0.50.10 -u -b 10M -t 5"], waitMs: 15000 },
  ],
  explanation:
    "sFlow packets go over UDP, and nobody confirms them. SW1 cannot see that they are lost, and `show sflow` looks normal. So check sFlow at both ends: do the samples leave the switch, and do they arrive at the collector?",
});

registerMission({
  id: "lan-trouble-sflow-rate",
  labId: "lan",
  kind: "troubleshoot",
  level: "intermediate",
  title: "H1 is missing in the traffic report",
  summary: "The traffic report is made from sFlow samples. It shows H2, but H1 is missing, although H1 sends as much as H2. The plan says: sample 1 packet in 256 on the ports of both hosts. An iperf3 server runs on SRV (10.0.50.10) for tests.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), [
      "configure terminal", "sflow enable", "sflow collector 10.0.50.10 6343",
      "interface Ethernet 0", "sflow sampling-rate 2560000", "exit", "interface Ethernet 1", "sflow sampling-rate 256", "end",
    ]);
    api.exec(api.deviceId("SRV"), "iperf3 -s");
  },
  objectives: [
    {
      id: "rate",
      title: "SW1 samples 1 packet in 256 on Ethernet0 and Ethernet1",
      hints: ["H1 is connected to Ethernet0 and H2 to Ethernet1. Compare the two ports: show sflow interface"],
      check: (c) => ["Ethernet0", "Ethernet1"].every((p) => sflowSessions(c.dev("SW1")).some((s) => s.port === p && s.adminState === "up" && s.sampleRate === 256)),
    },
    {
      id: "samples",
      title: "The collector has samples of H1's traffic, taken at 1 in 256",
      hints: ["Set the rate: interface Ethernet 0, then: sflow sampling-rate 256", "Then make traffic. On H1: iperf3 -c 10.0.50.10 -u -b 10M -t 5"],
      check: (c) => samplesAt(c, 256) > 0,
    },
  ],
  topology: TOPOLOGY,
  expected: "Ethernet0 and Ethernet1 are both sampled at 1 in 256, so H1 and H2 both appear at the collector.",
  diagnostics: [
    { device: "SW1", klish: "show sflow interface", look: "Compare the sampling rate of the two host ports. A larger number means fewer samples.", shows: /Ethernet0 +\| up +\| +2560000/ },
  ],
  traceHint: "The sFlow packets that SW1 sends to SRV contain samples of H2's traffic and almost none of H1's. The sFlow panel shows the source port and the rate of each sample.",
  rootCause: "The sampling rate of Ethernet0, the port of H1, is 1 in 2560000. It should be 1 in 256.",
  solution: [
    { device: "SW1", klish: ["configure terminal", "interface Ethernet 0", "sflow sampling-rate 256", "end"] },
    { device: "H1", shell: ["iperf3 -c 10.0.50.10 -u -b 10M -t 5"], waitMs: 15000 },
  ],
  explanation:
    "The switch copies on average one packet of N, and the collector multiplies by N. With N = 2560000 a host must send millions of packets before one is sampled. A rate that is too large hides hosts. A rate that is too small gives the CPU and the collector too much work.",
});
