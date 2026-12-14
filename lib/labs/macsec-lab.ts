/**
 * MACsec lab: two access switches joined by one protected cable.
 *
 *   PC1 192.168.10.11 — Ethernet0 SW1 Ethernet4 ═══ MACsec ═══ Ethernet4 SW2 Ethernet0 — PC2 192.168.10.12
 *
 * Both hosts are in VLAN 10; the uplink is an 802.1Q trunk, so even the VLAN tag is
 * inside the encrypted part. Profile "uplink": GCM-AES-128, must be encrypted, SW1 is
 * key server (priority 10 against 20). The macsec feature is disabled in a SONiC
 * image, so the lab enables it first, as an operator would.
 */
import { registerLab } from "./registry";

/** The example key of the sonic-swss tests (CAK in the type-7 form that CONFIG_DB keeps). */
export const LAB_CAK = "2363647040534355560e000802065d574d400e000e030307075f0e5050000e5541";
export const LAB_CKN = "01234567890123456789012345678912";

registerLab("macsec", (api) => {
  api.newLab();
  const sw1 = api.addDevice("switch", { x: 250, y: 160 }, 8);
  const sw2 = api.addDevice("switch", { x: 610, y: 160 }, 8);
  const pc1 = api.addDevice("pc", { x: 80, y: 360 });
  const pc2 = api.addDevice("pc", { x: 780, y: 360 });
  ([["SW1", sw1], ["SW2", sw2], ["PC1", pc1], ["PC2", pc2]] as const).forEach(([n, id]) => api.rename(id, n));
  api.setInterfaceIp(pc1, `${pc1}-if0`, "192.168.10.11", 24);
  api.setInterfaceIp(pc2, `${pc2}-if0`, "192.168.10.12", 24);
  api.connect(pc1, `${pc1}-if0`, sw1, `${sw1}-if0`);
  api.connect(sw1, `${sw1}-if4`, sw2, `${sw2}-if4`);
  api.connect(pc2, `${pc2}-if0`, sw2, `${sw2}-if0`);

  ([[sw1, 10], [sw2, 20]] as const).forEach(([sw, priority]) => {
    api.setAccessVlan(sw, `${sw}-if0`, 10);
    api.exec(sw, "exit"); // KLISH → Linux shell: MACsec has Click commands only
    api.exec(sw, "sudo config vlan member add 10 Ethernet4");
    api.exec(sw, "sudo config feature state macsec enabled");
    api.exec(sw, `sudo config macsec profile add uplink --priority ${priority} --primary_cak ${LAB_CAK} --primary_ckn ${LAB_CKN}`);
    api.exec(sw, "sudo config macsec port add Ethernet4 uplink");
  });

  api.hint(sw1, [
    "MACsec lab — the cable between SW1 and SW2 (Ethernet4) is encrypted with GCM-AES-128.",
    "1 Session:  show macsec Ethernet4     (after about 2 s: enable true, one SA in each direction)",
    "2 Traffic:  PC1: ping 192.168.10.12, then look at the frame on the cable: EtherType 0x88E5, no IP header",
    "3 Counters: show macsec Ethernet4 again: next packet number, OUT_PKTS_ENCRYPTED, IN_PKTS_OK",
    "4 Keys:     sudo tcpdump -i Ethernet4 -nn -v   shows the MKA packets (EAPOL) every 2 s",
    "            The capture point is inside of the port, so data packets show there before encryption.",
    "5 Break it: give SW2 another CAK. The port then passes EAPOL only.",
  ]);
  api.finish("MACsec — an encrypted uplink", sw1);
});
