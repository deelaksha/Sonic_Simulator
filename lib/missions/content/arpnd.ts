/**
 * Missions on the ARP lab (lib/labs/arp-lab.ts, registered as "arp" and
 * "arpnd": SW1 Vlan10 192.168.10.1/24, PC1–PC3 192.168.10.11–13 on
 * Ethernet0–2). Hosts age neighbours with Linux's 30 s base_reachable_time,
 * SW1's SVI with SONiC's 1800 s.
 */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { peekFeatureState } from "../../models/feature-state";
import { ArpRuntime, ARP_RT } from "../../protocols/arp";

const TOPOLOGY =
  "SW1 (gateway Vlan10 192.168.10.1/24) with PC1 .11 on Ethernet0, PC2 .12 on Ethernet1 and PC3 .13 on Ethernet2, all in VLAN 10.";

const hasArp = (c: CheckCtx, dev: string, ip: string) => c.dev(dev).arpTable.some((e) => e.ip === ip);
const owners = (c: CheckCtx, ip: string) => Object.values(c.net.devices).filter((d) => d.interfaces.some((i) => i.ipv4.some((a) => a.address === ip))).length;

registerMission({
  id: "arpnd-cache-aging",
  labId: "arpnd",
  kind: "mission",
  level: "beginner",
  title: "Follow an ARP entry from birth to STALE",
  summary:
    "Watch ARP resolve an address on a host and on the switch, change how long SW1 keeps its entries, and watch a host's entry age from REACHABLE to STALE.",
  objectives: [
    {
      id: "host-cache",
      title: "Ping PC2 from PC1, then show PC1's ARP cache",
      hints: ["On PC1: `ping -c 1 192.168.10.12`, then `ip neigh` (or `arp -n`). The entry maps PC2's IP to its MAC, state REACHABLE."],
      check: (c) => c.typed("PC1", /ip neigh|ip n\b|arp -n|\barp$/) && hasArp(c, "PC1", "192.168.10.12"),
    },
    {
      id: "switch-cache",
      title: "Make SW1 learn PC1, then find PC1 in SW1's ARP table",
      hints: [
        "SW1 only learns a host when it talks to SW1 itself (its gateway 192.168.10.1). PC1 → PC2 traffic is switched and SW1's ARP table never sees it.",
        "On PC1: `ping -c 1 192.168.10.1`. On SW1: `show ip arp` in sonic-cli, or `show arp` in the shell, which also lists the FDB port.",
      ],
      check: (c) => c.typed("SW1", /show (ip )?arp/) && hasArp(c, "SW1", "192.168.10.11"),
    },
    {
      id: "timeout",
      title: "Set SW1's ARP aging on Vlan10 to 300 seconds",
      hints: [
        "SONiC keeps SVI neighbours for 1800 s, much longer than a Linux host's 30 s. The timer is set per interface.",
        "sonic-cli → configure terminal → interface Vlan 10 → ip arp timeout 300",
      ],
      check: (c) => peekFeatureState<ArpRuntime>(c.dev("SW1"), ARP_RT)?.timeouts?.Vlan10 === 300,
    },
    {
      id: "stale",
      title: "Wait until PC1's entry for PC2 turns STALE, and show it",
      hints: [
        "Linux keeps an unused entry REACHABLE for about base_reachable_time (30 s), then marks it STALE. A STALE entry is still used, and the next packet triggers a re-check.",
        "Wait half a minute, then run `ip neigh` on PC1 again.",
      ],
      check: (c) => c.typed("PC1", /ip neigh|arp -n/) && /^192\.168\.10\.12 .*STALE/m.test(c.shell("PC1", "ip neigh")),
    },
  ],
  solution: [
    { device: "PC1", shell: ["ping -c 1 192.168.10.12", "ip neigh"] },
    { device: "PC1", shell: ["ping -c 1 192.168.10.1"] },
    { device: "SW1", shell: ["show ip arp"] },
    { device: "SW1", klish: ["configure terminal", "interface Vlan 10", "ip arp timeout 300", "end"], waitMs: 35000 },
    { device: "PC1", shell: ["ip neigh"] },
  ],
  explanation:
    "ARP (RFC 826) maps an IPv4 address to a MAC with a broadcast request and a unicast reply, and both ends cache the result. PC1 resolved PC2 directly because they share the subnet. SW1 learned PC1 only once PC1 talked to the SVI. The Linux neighbour state machine marks an entry STALE after base_reachable_time (30 s on hosts) and re-checks it on next use. SONiC raises the SVI default to 1800 s so that a router with thousands of hosts doesn't keep re-ARPing them. `ip arp timeout` on the interface sets that timer (base_reachable_time) per SVI.",
});

registerMission({
  id: "arpnd-trouble-static",
  labId: "arpnd",
  kind: "troubleshoot",
  level: "intermediate",
  title: "PC2 can't reach its gateway",
  summary:
    "PC2 (192.168.10.12) can talk to PC1 and PC3, but not to its default gateway 192.168.10.1 on SW1. PC1 and PC3 reach the gateway fine. PC2's cabling and IP settings were checked twice. Don't change PC2.",
  inject(api) {
    api.runCliScript(api.deviceId("SW1"), ["configure terminal", "interface Vlan 10", "ip arp 192.168.10.12 00:11:22:33:44:55", "end"]);
  },
  objectives: [
    {
      id: "gateway",
      title: "PC2 can ping 192.168.10.1",
      hints: [
        "PC2's request reaches SW1, but does the reply come back? Compare PC2's MAC (`ip link` on PC2) with what SW1 has for 192.168.10.12 (`show ip arp` / `show arp`).",
        "The entry is of type STATIC, and in `show arp` it has no FDB port. A static entry is never refreshed by ARP replies and survives `clear ip arp`.",
        "Delete it: interface Vlan 10 → no ip arp 192.168.10.12 00:11:22:33:44:55. SW1 then resolves PC2 dynamically again.",
      ],
      check: (c) => c.ping("PC2", "192.168.10.1"),
    },
    {
      id: "correct-mac",
      title: "SW1 has no wrong entry for 192.168.10.12 (any entry must carry PC2's MAC)",
      check: (c) => {
        const mac = c.dev("PC2").interfaces[0].mac.toLowerCase();
        return c.dev("SW1").arpTable.filter((e) => e.ip === "192.168.10.12").every((e) => e.mac.toLowerCase() === mac);
      },
    },
    {
      id: "pc2-unchanged",
      title: "PC2 still uses 192.168.10.12",
      check: (c) => c.dev("PC2").interfaces[0].ipv4.some((a) => a.address === "192.168.10.12"),
    },
  ],
  topology: TOPOLOGY,
  expected: "PC2 reaches its gateway 192.168.10.1, like PC1 and PC3.",
  diagnostics: [
    { device: "PC2", shell: "ping -c 1 192.168.10.1", look: "A timeout: the request goes out, but no reply comes in.", shows: /Request timeout/ },
    { device: "PC2", shell: "ip link", look: "Write down the MAC address of PC2." },
    { device: "SW1", klish: "show ip arp", look: "Compare the MAC address for 192.168.10.12 with that of PC2. Look also at the column Type.", shows: /192\.168\.10\.12 +00:11:22:33:44:55 .*STATIC/ },
  ],
  traceHint: "SW1 receives the echo request and sends a reply, but to the destination MAC 00:11:22:33:44:55. The reply goes out of all ports, and PC2 drops it: 'frame not addressed to eth0'.",
  rootCause: "SW1 has a static ARP entry for 192.168.10.12 with the MAC address 00:11:22:33:44:55. PC2 has another MAC address.",
  solution: [{ device: "SW1", klish: ["show ip arp", "configure terminal", "interface Vlan 10", "no ip arp 192.168.10.12 00:11:22:33:44:55", "end"] }],
  explanation:
    "Traffic from PC2 to PC1 and PC3 is only switched and does not use the ARP table of SW1, so it kept working. A static entry is not corrected by ARP, and `clear ip arp` does not remove it. When it is deleted, it also leaves the kernel, APPL_DB and ASIC_DB, and SW1 resolves PC2 again with the next packet.",
});

registerMission({
  id: "arpnd-trouble-duplicate",
  labId: "arpnd",
  kind: "troubleshoot",
  level: "intermediate",
  title: "A new PC and a vanishing neighbour",
  summary:
    "Since a new workstation was plugged into SW1 port Ethernet2 (PC3), users say PC2 (192.168.10.12) drops their sessions at random. On top of that, nobody can reach 192.168.10.13, the address IPAM assigned to that new workstation.",
  inject(api) {
    const pc3 = api.deviceId("PC3");
    api.exec(pc3, "ip addr del 192.168.10.13/24 dev eth0");
    api.exec(pc3, "ip addr add 192.168.10.12/24 dev eth0");
  },
  objectives: [
    {
      id: "pc3-reachable",
      title: "PC1 can ping 192.168.10.13",
      hints: [
        "Ping 192.168.10.12 from PC1 a few times and watch `ip neigh` on PC1 and `show arp` / `show mac address-table` on SW1. Does the MAC (and port) behind .12 stay the same?",
        "`arping -D -c 2 192.168.10.12` on PC1 checks whether someone answers for an address. Then look at `ip addr` on the machines in the VLAN.",
        "PC3 is configured with PC2's address. On PC3: ip addr del 192.168.10.12/24 dev eth0, then ip addr add 192.168.10.13/24 dev eth0",
      ],
      check: (c) => c.ping("PC1", "192.168.10.13"),
    },
    {
      id: "unique",
      title: "Only one machine owns 192.168.10.12, and PC1 reaches it",
      check: (c) => owners(c, "192.168.10.12") === 1 && c.ping("PC1", "192.168.10.12"),
    },
  ],
  topology: TOPOLOGY,
  expected: "Each PC has its own address: PC2 has 192.168.10.12 and PC3 has 192.168.10.13. PC1 reaches both.",
  diagnostics: [
    { device: "PC1", shell: "arping -c 1 192.168.10.12", look: "One request should give one reply. How many replies come, and from which MAC addresses?", shows: /Received 2 response/ },
    { device: "SW1", shell: "show mac address-table", look: "Find the ports of the two MAC addresses. This tells you which machines answer." },
    { device: "PC3", shell: "ip addr", look: "Compare the address of the machine with the plan.", shows: /inet 192\.168\.10\.12\/24/ },
  ],
  traceHint: "One ARP request for 192.168.10.12 gets two replies with different sender MAC addresses, one from SW1 Ethernet1 and one from Ethernet2.",
  rootCause: "PC3 has the address 192.168.10.12, which belongs to PC2. Nobody has PC3's own address 192.168.10.13.",
  solution: [{ device: "PC3", shell: ["ip addr", "ip addr del 192.168.10.12/24 dev eth0", "ip addr add 192.168.10.13/24 dev eth0"] }],
  explanation:
    "Both PCs answer the ARP request for 192.168.10.12. Linux keeps the reply that comes first and ignores another one for a second, so each device may talk to a different PC, and this changes when an entry is renewed. ARP does not check who owns an address, and Linux writes no log message about it. `arping -D` checks an address before it is used (RFC 5227).",
});
