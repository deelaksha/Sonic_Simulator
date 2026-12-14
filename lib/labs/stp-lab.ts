/**
 * Spanning tree lab: three switches in a ring, one host on each, all in VLAN 10.
 *
 *            SW1 (priority 4096, root) ── Ethernet2 ── H1 192.168.10.11
 *        Ethernet0 /          \ Ethernet1
 *      Ethernet0 /              \ Ethernet0
 *   H2 ── SW2 ── Ethernet1 ═══ Ethernet1 ── SW3 ── H3
 *   .12  Ethernet2                      Ethernet2  .13
 *
 * The ring survives one broken cable. Spanning tree blocks one port, so that it is not a loop.
 */
import { registerLab } from "./registry";

registerLab("stp", (api) => {
  api.newLab();
  const sw = [
    { x: 440, y: 100 },
    { x: 220, y: 320 },
    { x: 660, y: 320 },
  ].map((pos) => api.addDevice("switch", pos, 4));
  const hosts = [
    { x: 700, y: 60 },
    { x: 40, y: 460 },
    { x: 840, y: 460 },
  ].map((pos) => api.addDevice("pc", pos));
  sw.forEach((s, i) => api.rename(s, `SW${i + 1}`));
  hosts.forEach((h, i) => {
    api.rename(h, `H${i + 1}`);
    api.setInterfaceIp(h, `${h}-if0`, `192.168.10.${11 + i}`, 24);
    api.connect(h, `${h}-if0`, sw[i], `${sw[i]}-if2`);
  });
  api.connect(sw[0], `${sw[0]}-if0`, sw[1], `${sw[1]}-if0`);
  api.connect(sw[0], `${sw[0]}-if1`, sw[2], `${sw[2]}-if0`);
  api.connect(sw[1], `${sw[1]}-if1`, sw[2], `${sw[2]}-if1`);

  sw.forEach((s, i) =>
    api.runCliScript(s, [
      "configure terminal",
      "vlan 10",
      "spanning-tree mode rapid-pvst",
      ...(i === 0 ? ["spanning-tree priority 4096"] : []),
      ...[0, 1].flatMap((n) => [`interface Ethernet ${n}`, "switchport trunk allowed Vlan 10", "exit"]),
      "interface Ethernet 2",
      "switchport access Vlan 10",
      "end",
    ]),
  );
  api.hint(sw[0], [
    "Spanning tree lab: SW1, SW2 and SW3 in a ring, H1-H3 192.168.10.11-13 in VLAN 10",
    "1 Roles:     show spanning-tree   on each switch: one root bridge, and one BLK port in the ring",
    "2 Path:      H1: ping 192.168.10.13   then show mac address-table on SW1",
    "3 Failure:   delete the cable SW1-SW3: the blocked port starts to forward and the ping still works",
    "4 Priority:  SW3: configure terminal, spanning-tree priority 0   - SW3 becomes the root",
    "5 Loop:      SW3: configure terminal, no spanning-tree mode   then ping from H1 and look at the trace",
  ]);
  api.finish("Spanning tree: a ring of three switches", sw[0]);
});
