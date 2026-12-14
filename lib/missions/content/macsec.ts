/** Missions on the MACsec lab (lib/labs/macsec-lab.ts: SW1 and SW2 joined by an encrypted cable on Ethernet4). */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { encodeCak, peekMacsecRuntime } from "../../protocols/macsec";
import { LAB_CAK, LAB_CKN } from "../../labs/macsec-lab";

const CAK_256 = "3946080a0407070303530256560a04504650530352565e731f1a5c4f524f4b5a5e547b79777c6663754b5e465253050d0d0503565a48470b0b030604020c520a54";

const session = (c: CheckCtx, sw: string) => peekMacsecRuntime(c.dev(sw))?.ports.Ethernet4;
const secured = (c: CheckCtx) => ["SW1", "SW2"].every((sw) => session(c, sw)?.encodingAn !== undefined);

registerMission({
  id: "macsec-encrypt",
  labId: "macsec",
  kind: "mission",
  level: "intermediate",
  title: "Read an encrypted link",
  summary:
    "The cable between SW1 and SW2 is protected with MACsec. See the session and its keys, prove that PC1's traffic is encrypted, then move the link to a stronger cipher: a new profile \"uplink256\" with GCM-AES-256 on Ethernet4 of both switches.",
  objectives: [
    {
      id: "session",
      title: "Look at the MACsec session on SW1",
      hints: ["At the Linux prompt of SW1: show macsec Ethernet4. `enable true` means that both ends agreed on a key."],
      check: (c) => c.typed("SW1", /show\s+macsec/),
    },
    {
      id: "encrypted",
      title: "Send traffic from PC1 to PC2 and see SW1's encrypted packets counted",
      hints: ["PC1: ping 192.168.10.12", "show macsec Ethernet4 on SW1: SAI_MACSEC_SA_STAT_OUT_PKTS_ENCRYPTED in the egress SA, SAI_MACSEC_SA_STAT_IN_PKTS_OK in the ingress SA."],
      check: (c) => c.typed("PC1", /ping\s.*192\.168\.10\.12/) && Object.values(session(c, "SW1")?.txSa ?? {}).some((sa) => sa.pktsEncrypted > 0),
    },
    {
      id: "aes256",
      title: "Both ends run GCM-AES-256 and PC1 still reaches PC2",
      hints: [
        "A 256-bit profile needs a longer CAK: 130 characters in CONFIG_DB (two digits of salt, then 64 encoded hex digits).",
        "config macsec profile add uplink256 --cipher_suite GCM-AES-256 --primary_cak <130 hex characters> --primary_ckn <name>, the same on both switches, then config macsec port add Ethernet4 uplink256.",
        `This key is valid: ${CAK_256}`,
      ],
      check: (c) => secured(c) && ["SW1", "SW2"].every((sw) => session(c, sw)!.cipher === "GCM-AES-256") && c.ping("PC1", "192.168.10.12"),
    },
  ],
  solution: [
    { device: "SW1", shell: ["show macsec Ethernet4"], waitMs: 5000 },
    { device: "PC1", shell: ["ping -c 2 192.168.10.12"] },
    ...["SW1", "SW2"].map((device) => ({
      device,
      shell: [
        `sudo config macsec profile add uplink256 --cipher_suite GCM-AES-256 --primary_cak ${CAK_256} --primary_ckn ${LAB_CKN}`,
        "sudo config macsec port add Ethernet4 uplink256",
      ],
    })),
    { device: "SW1", waitMs: 15000 },
  ],
  explanation:
    "MACsec protects one cable. The two ports prove to each other that they know the same CAK (MKA, in EAPOL frames), the key server makes a session key (SAK) and sends it wrapped with a key derived from the CAK. From then on every frame but EAPOL is sent with EtherType 0x88E5: a packet number, the sender's SCI, the encrypted original frame and a 16-byte check value.\nThe cipher suite belongs to the profile, and its CAK has the same length as the session key. Changing the profile of a port restarts the key agreement, so traffic stops until both ends run the new one.",
});

registerMission({
  id: "macsec-trouble-cak",
  labId: "macsec",
  kind: "troubleshoot",
  level: "intermediate",
  title: "The link is up and nothing passes",
  summary:
    "After a planned key change last night PC1 cannot reach PC2 any more. The port Ethernet4 is up on both switches and the cable was tested. Restore the connection; the link must stay encrypted.",
  inject(api) {
    const sw2 = api.deviceId("SW2");
    api.exec(sw2, "sudo config macsec port del Ethernet4");
    api.exec(sw2, "sudo config macsec profile del uplink");
    api.exec(sw2, `sudo config macsec profile add uplink --priority 20 --primary_cak ${encodeCak("00112233445566778899aabbccddeeff")} --primary_ckn ${LAB_CKN}`);
    api.exec(sw2, "sudo config macsec port add Ethernet4 uplink");
  },
  objectives: [
    {
      id: "secured",
      title: "Ethernet4 is secured on both switches",
      hints: [
        "The port is up, so look above the cable: `show dropcounters counts` and `show macsec Ethernet4` in the switch's shell. Is `enable` true?",
        "`show logging` on either switch: what does wpa_supplicant say about the neighbour's packets?",
        "An ICV that does not match means that the CAKs differ. Compare MACSEC_PROFILE in `show runningconfiguration all` (or sonic-db-cli CONFIG_DB hgetall 'MACSEC_PROFILE|uplink') on both switches.",
        `SW2: config macsec port del Ethernet4, config macsec profile del uplink, config macsec profile add uplink --priority 20 --primary_cak ${LAB_CAK} --primary_ckn ${LAB_CKN}, config macsec port add Ethernet4 uplink`,
      ],
      check: secured,
    },
    { id: "ping", title: "PC1 reaches PC2", check: (c) => c.ping("PC1", "192.168.10.12") },
  ],
  topology: "PC1 192.168.10.11 — Ethernet0 SW1 Ethernet4 — Ethernet4 SW2 Ethernet0 — PC2 192.168.10.12. Both hosts are in VLAN 10, the cable on Ethernet4 is a trunk.",
  expected: "Both switches run MACsec on Ethernet4 with the profile uplink, and PC1 reaches PC2.",
  diagnostics: [
    { device: "PC1", shell: "ping -c 1 192.168.10.12", look: "'Destination Host Unreachable': PC1 gets no ARP reply from PC2.", shows: /Destination Host Unreachable/ },
    { device: "SW1", shell: "show macsec Ethernet4", look: "`enable` tells if both ends have agreed on a key. `show logging` has the messages of wpa_supplicant about its neighbour.", shows: /enable +false/ },
    { device: "SW2", shell: "sonic-db-cli CONFIG_DB hgetall 'MACSEC_PROFILE|uplink'", look: "Compare primary_cak and primary_ckn with SW1.", shows: new RegExp(`primary_cak': '(?!${LAB_CAK})`) },
  ],
  traceHint: "The frame of PC1 ends at Ethernet4 of SW1: 'MACsec port is not secured'. Only EAPOL frames (MKA) cross the cable.",
  rootCause: "The profile uplink of SW2 has another CAK than the one of SW1.",
  solution: [
    {
      device: "SW2",
      shell: [
        "sudo config macsec port del Ethernet4",
        "sudo config macsec profile del uplink",
        `sudo config macsec profile add uplink --priority 20 --primary_cak ${LAB_CAK} --primary_ckn ${LAB_CKN}`,
        "sudo config macsec port add Ethernet4 uplink",
      ],
      waitMs: 15000,
    },
  ],
  explanation:
    "SW2 had been given another CAK under the same key name (CKN). Each MKA packet carries a check value computed with a key derived from the CAK, so each switch found the other's packets invalid, no session key was agreed, and a port with a MACsec profile passes nothing but EAPOL without one: SONiC runs it as \"must secure\". The same CAK on both ends brings the session back within a few seconds.\nA profile in use cannot be deleted or changed: take it off the port first.",
});
