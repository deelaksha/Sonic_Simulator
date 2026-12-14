/**
 * SRv6 lab: an IPv4 customer (Vrf1) at both ends of an IPv6-only network, joined by micro-SIDs.
 *
 *   PC1 10.1.0.10 — Ethernet0 SW1 Ethernet4 — Ethernet0 SW2 Ethernet4 — Ethernet4 SW3 Ethernet0 — PC2 10.3.0.10
 *                   Vrf1         2001:db8:12::/64        2001:db8:23::/64          Vrf1
 *
 * Every switch has the locator fcbb:bbbb:<N>::/48 (block 32, node 16 bits) and its uN SID. SW1
 * and SW3 also have fcbb:bbbb:<N>:fe04::/64 = uDT46: decapsulate and look up in Vrf1. The edge
 * switches send the other site's prefix to one address that holds three SIDs:
 * fcbb:bbbb:2:3:fe04:: = through SW2, to SW3, into Vrf1. SW2 knows no customer route.
 *
 * Locators and SIDs go into CONFIG_DB (there is no `config` command for them); the routes with
 * segments exist in FRR only (vtysh).
 */
import { registerLab } from "./registry";

registerLab("srv6", (api) => {
  api.newLab();
  const sw1 = api.addDevice("switch", { x: 220, y: 160 }, 8);
  const sw2 = api.addDevice("switch", { x: 460, y: 160 }, 8);
  const sw3 = api.addDevice("switch", { x: 700, y: 160 }, 8);
  const pc1 = api.addDevice("pc", { x: 80, y: 360 });
  const pc2 = api.addDevice("pc", { x: 840, y: 360 });
  ([["SW1", sw1], ["SW2", sw2], ["SW3", sw3], ["PC1", pc1], ["PC2", pc2]] as const).forEach(([n, id]) => api.rename(id, n));
  api.setInterfaceIp(pc1, `${pc1}-if0`, "10.1.0.10", 24);
  api.setInterfaceIp(pc2, `${pc2}-if0`, "10.3.0.10", 24);
  api.exec(pc1, "ip route add default via 10.1.0.1");
  api.exec(pc2, "ip route add default via 10.3.0.1");
  api.connect(pc1, `${pc1}-if0`, sw1, `${sw1}-if0`);
  api.connect(sw1, `${sw1}-if4`, sw2, `${sw2}-if0`);
  api.connect(sw2, `${sw2}-if4`, sw3, `${sw3}-if4`);
  api.connect(pc2, `${pc2}-if0`, sw3, `${sw3}-if0`);

  const run = (sw: string, commands: string[]) => {
    api.exec(sw, "exit"); // KLISH → Linux shell
    commands.forEach((c) => api.exec(sw, c));
  };
  const locator = (n: number) => [
    `sonic-db-cli CONFIG_DB hset 'SRV6_MY_LOCATORS|loc${n}' prefix fcbb:bbbb:${n}::`,
    `sonic-db-cli CONFIG_DB hset 'SRV6_MY_SIDS|loc${n}|fcbb:bbbb:${n}::/48' action uN decap_dscp_mode uniform`,
  ];
  const edge = (sw: string, n: number, link: string, peer: string, far: number) => {
    api.runCliScript(sw, [
      "configure terminal",
      "ip vrf Vrf1",
      "interface Ethernet 0",
      "ip vrf forwarding Vrf1",
      `ip address 10.${n}.0.1/24`,
      "exit",
      "interface Ethernet 4",
      `ipv6 address ${link}/64`,
      "exit",
      "interface Loopback 0",
      `ipv6 address 2001:db8::${n}/128`,
      "exit",
      `ipv6 route fcbb:bbbb:2::/48 ${peer}`,
      "end",
    ]);
    run(sw, [
      ...locator(n),
      `sonic-db-cli CONFIG_DB hset 'SRV6_MY_SIDS|loc${n}|fcbb:bbbb:${n}:fe04::/64' action uDT46 decap_vrf Vrf1 decap_dscp_mode uniform`,
      `vtysh -c "configure terminal" -c "ip route 10.${far}.0.0/24 sr0 segments fcbb:bbbb:2:${far}:fe04:: nexthop-vrf default vrf Vrf1"`,
    ]);
  };
  api.runCliScript(sw2, [
    "configure terminal",
    "interface Ethernet 0",
    "ipv6 address 2001:db8:12::2/64",
    "exit",
    "interface Ethernet 4",
    "ipv6 address 2001:db8:23::2/64",
    "exit",
    "ipv6 route fcbb:bbbb:1::/48 2001:db8:12::1",
    "ipv6 route fcbb:bbbb:3::/48 2001:db8:23::3",
    "end",
  ]);
  run(sw2, locator(2));
  edge(sw1, 1, "2001:db8:12::1", "2001:db8:12::2", 3);
  edge(sw3, 3, "2001:db8:23::3", "2001:db8:23::2", 1);

  api.hint(sw1, [
    "SRv6 lab — IPv4 of Vrf1 crosses an IPv6-only network in one IPv6 address that lists the way.",
    "1 Route:   vtysh -c \"show ip route vrf Vrf1\"     10.3.0.0/24 goes to seg6 fcbb:bbbb:2:3:fe04::",
    "2 SIDs:    sonic-db-cli APPL_DB keys 'SRV6*'      on SW2: un; on SW1 and SW3: un and udt46",
    "3 Traffic: PC1: ping 10.3.0.10, then open the packet on both cables of SW2: the destination has lost \"2\"",
    "4 Count:   sudo counterpoll srv6 enable, then show srv6 stats (the counters are read every 10 s)",
    "5 Break it: delete the uDT46 SID of SW3 or the route of SW2 to fcbb:bbbb:3::/48, and ping again.",
  ]);
  api.finish("SRv6 — micro-SIDs", sw1);
});
