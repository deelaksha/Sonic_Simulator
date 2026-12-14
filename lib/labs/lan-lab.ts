/**
 * Switching and routing lab: one small office network.
 *
 *   H1 10.0.10.11 (VLAN 10) ── Ethernet0 ┐                    ┌ Ethernet0 ── H3 10.0.10.13 (VLAN 10)
 *                                        SW1 Ethernet2 ═══ Ethernet2 SW2
 *   H2 10.0.20.12 (VLAN 20) ── Ethernet1 ┘  trunk 10,20       └ Ethernet1 ── H4 (VLAN 20, DHCP)
 *                                         │ Ethernet3 10.0.0.1/30
 *                                         │ Ethernet0 10.0.0.2/30
 *                                        CORE ── Ethernet1 10.0.50.1/24 ── SRV 10.0.50.10 (DHCP server, sFlow collector)
 *                                             ── Ethernet2 10.0.60.1/24 ── TIME 10.0.60.10 (NTP server)
 *
 * SW1 is the gateway of both VLANs, relays H4's DHCP requests to SRV and takes its time from TIME.
 */
import { registerLab } from "./registry";

registerLab("lan", (api) => {
  api.newLab();
  const sw1 = api.addDevice("switch", { x: 320, y: 220 }, 4);
  const sw2 = api.addDevice("switch", { x: 660, y: 220 }, 4);
  const core = api.addDevice("switch", { x: 320, y: 20 }, 4);
  const srv = api.addDevice("dhcp-server", { x: 660, y: 20 });
  const time = api.addDevice("server", { x: 20, y: 20 });
  const h1 = api.addDevice("pc", { x: 40, y: 320 });
  const h2 = api.addDevice("pc", { x: 260, y: 440 });
  const h3 = api.addDevice("pc", { x: 620, y: 440 });
  const h4 = api.addDevice("pc", { x: 860, y: 440 });
  ([["SW1", sw1], ["SW2", sw2], ["CORE", core], ["SRV", srv], ["TIME", time], ["H1", h1], ["H2", h2], ["H3", h3], ["H4", h4]] as const).forEach(([n, id]) => api.rename(id, n));

  ([[h1, "10.0.10.11", "10.0.10.1"], [h2, "10.0.20.12", "10.0.20.1"], [h3, "10.0.10.13", "10.0.10.1"], [srv, "10.0.50.10", "10.0.50.1"], [time, "10.0.60.10", "10.0.60.1"]] as const).forEach(([h, ip, gw]) => {
    api.setInterfaceIp(h, `${h}-if0`, ip, 24);
    api.setDefaultGateway(h, gw);
  });
  api.connect(h1, `${h1}-if0`, sw1, `${sw1}-if0`);
  api.connect(h2, `${h2}-if0`, sw1, `${sw1}-if1`);
  api.connect(h3, `${h3}-if0`, sw2, `${sw2}-if0`);
  api.connect(h4, `${h4}-if0`, sw2, `${sw2}-if1`);
  api.connect(sw1, `${sw1}-if2`, sw2, `${sw2}-if2`);
  api.connect(sw1, `${sw1}-if3`, core, `${core}-if0`);
  api.connect(core, `${core}-if1`, srv, `${srv}-if0`);
  api.connect(core, `${core}-if2`, time, `${time}-if0`);

  const access = (n: number, vlan: number) => [`interface Ethernet ${n}`, `switchport access Vlan ${vlan}`, "exit"];
  const trunk = ["interface Ethernet 2", "switchport trunk allowed Vlan 10,20", "exit"];
  api.runCliScript(sw1, [
    "configure terminal",
    "interface Vlan 10",
    "ip address 10.0.10.1/24",
    "exit",
    "interface Vlan 20",
    "ip address 10.0.20.1/24",
    "ip dhcp-relay 10.0.50.10",
    "exit",
    ...access(0, 10),
    ...access(1, 20),
    ...trunk,
    "interface Ethernet 3",
    "ip address 10.0.0.1/30",
    "exit",
    "ip route 10.0.50.0/24 10.0.0.2",
    "ip route 10.0.60.0/24 10.0.0.2",
    "ntp server 10.0.60.10",
    "end",
  ]);
  api.runCliScript(sw2, ["configure terminal", "vlan 10", "vlan 20", ...access(0, 10), ...access(1, 20), ...trunk, "end"]);
  api.runCliScript(core, [
    "configure terminal",
    "interface Ethernet 0",
    "ip address 10.0.0.2/30",
    "exit",
    "interface Ethernet 1",
    "ip address 10.0.50.1/24",
    "exit",
    "interface Ethernet 2",
    "ip address 10.0.60.1/24",
    "exit",
    "ip route 10.0.10.0/24 10.0.0.1",
    "ip route 10.0.20.0/24 10.0.0.1",
    "end",
  ]);
  api.setDhcpPool(srv, { subnet: "10.0.20.0", prefix: 24, gateway: "10.0.20.1", dns: "10.0.50.10" });
  api.startCollector(srv);

  api.hint(sw1, [
    "Switching and routing lab: VLAN 10 and 20 on SW1 and SW2, SW1 routes between them and to CORE",
    "1 Switching:  H1: ping 10.0.10.13   then on SW1 and SW2: show mac address-table",
    "2 Trunk:      show Vlan   - Ethernet2 carries both VLANs with an 802.1Q tag",
    "3 Inter-VLAN: H1: ping 10.0.20.12   then traceroute 10.0.20.12 (the gateway is a hop)",
    "4 Routing:    H1: ping 10.0.50.10   show ip route on SW1 and CORE",
    "5 DHCP relay: H4: dhclient   - SW1 relays the request to SRV",
    "6 sFlow:      configure terminal, sflow enable, sflow collector 10.0.50.10 6343",
    "7 NTP:        show ntp associations   - SW1 takes its time from TIME (10.0.60.10)",
  ]);
  api.finish("Switching and routing: two VLANs, a trunk, a router", sw1);
});
