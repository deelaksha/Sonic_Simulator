/** Missions on the switching and routing lab (lib/labs/lan-lab.ts). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { normalizeMac } from "../../models/mac";
import { peekCollector } from "../../sflow/collector";

const macOf = (c: CheckCtx, host: string) => c.dev(host).interfaces[0].mac;
/** Port and VLAN in which a switch has learned a host's MAC address. */
const learnedOn = (c: CheckCtx, sw: string, host: string) => {
  const e = c.dev(sw).macTable.find((m) => normalizeMac(m.mac) === normalizeMac(macOf(c, host)));
  return e && c.dev(sw).interfaces.find((i) => i.id === e.interfaceId)?.name;
};
const bigPing = (c: CheckCtx) => / 0% packet loss/.test(c.shell("H1", "ping -c 1 -M do -s 1472 10.0.50.10"));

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
  solution: [{ device: "SW2", klish: ["configure terminal", "interface Ethernet 2", "switchport trunk allowed Vlan add 10", "end"] }],
  explanation:
    "VLAN 10 was missing from the allowed list of SW2's trunk port. SW1 still sent H1's frames with tag 10, and SW2 dropped them on arrival. A VLAN must be allowed on both ends of a trunk: a one-sided list gives no link error, only silence in that VLAN.",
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
  solution: [{ device: "H2", shell: ["ip route del default", "ip route add default via 10.0.20.1"] }],
  explanation:
    "H2's default gateway was 10.0.20.254, an address nobody has. For a destination in another subnet a host sends an ARP request for its gateway, not for the destination. Nobody answered, so the packet never left H2. Traffic inside the subnet does not need the gateway and kept working.",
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
  solution: [{ device: "CORE", klish: ["configure terminal", "ip route 10.0.20.0/24 10.0.0.1", "end"] }],
  explanation:
    "The requests reached the server, but CORE had no route back to 10.0.20.0/24 and dropped the replies. Routing is decided separately for each direction and at each router. When a ping fails, find out first whether the request or the reply is lost.",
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
  solution: [
    { device: "SW1", klish: ["configure terminal", "interface Vlan 20", "no ip dhcp-relay 10.0.50.99", "ip dhcp-relay 10.0.50.10", "end"] },
    { device: "H4", shell: ["dhclient"] },
  ],
  explanation:
    "The relay on Vlan20 pointed to 10.0.50.99, where no server runs. A relay takes the client's broadcast, writes its own address in VLAN 20 (10.0.20.1) into the giaddr field and sends it as a unicast to the configured server. The server chooses the address pool by giaddr, and sends its answer back to that address.",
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
        "SW1's Ethernet3 has MTU 1400: interface Ethernet 3, then: no mtu",
      ],
      check: bigPing,
    },
  ],
  solution: [{ device: "SW1", klish: ["configure terminal", "interface Ethernet 3", "no mtu", "end"] }],
  explanation:
    "Ethernet3 on SW1 had an MTU of 1400 bytes, so 1500-byte packets did not fit. A packet with the DF bit is dropped, and the router answers with ICMP 'fragmentation needed' and the MTU that fits. A host that receives this message sends smaller packets to that destination (path MTU discovery). Where a firewall blocks the message, large transfers hang while ping works.",
});
