/**
 * AAA labs: how an administrator logs in to a SONiC switch over SSH.
 *
 *   ADMIN 192.168.1.10 ── Ethernet0 192.168.1.1/24 S1 eth0 192.168.100.1/24 ── MGMT (L2)
 *                                                                              ├─ AUTH1 192.168.100.250
 *                                                                              └─ AUTH2 192.168.100.251
 *
 *   tacacs  AUTH1 and AUTH2 run tac_plus; S1 still logs in with local accounts only
 *   radius  AUTH1 and AUTH2 run FreeRADIUS; S1 as above
 *   aaa     AUTH1 runs tac_plus, AUTH2 runs FreeRADIUS; S1 uses TACACS+ with local fallback
 * Example users on every server: alice (priv-lvl 15) and bob (priv-lvl 1).
 */
import { LabApi, registerLab } from "./registry";
import type { AaaServerKind } from "../protocols/aaa/servers";

interface AaaTopology { s1: string; admin: string; auth1: string; auth2: string }

export const LAB_KEY = "Lab-key-1";
const SSH = "sshpass -p Alice-lab-15 ssh alice@192.168.1.1";

function topology(api: LabApi, kinds: [AaaServerKind, AaaServerKind]): AaaTopology {
  api.newLab();
  const admin = api.addDevice("pc", { x: 80, y: 260 });
  const s1 = api.addDevice("switch", { x: 340, y: 260 }, 4);
  const mgmt = api.addDevice("switch", { x: 600, y: 260 }, 4);
  const auth1 = api.addDevice("server", { x: 860, y: 140 });
  const auth2 = api.addDevice("server", { x: 860, y: 380 });
  [["ADMIN", admin], ["S1", s1], ["MGMT", mgmt], ["AUTH1", auth1], ["AUTH2", auth2]].forEach(([n, id]) => api.rename(id, n));
  api.setInterfaceIp(admin, `${admin}-if0`, "192.168.1.10", 24);
  api.setDefaultGateway(admin, "192.168.1.1");
  api.setInterfaceIp(s1, `${s1}-if0`, "192.168.1.1", 24);
  api.setInterfaceIp(s1, `${s1}-mgmt`, "192.168.100.1", 24);
  api.setInterfaceIp(auth1, `${auth1}-if0`, "192.168.100.250", 24);
  api.setInterfaceIp(auth2, `${auth2}-if0`, "192.168.100.251", 24);
  api.connect(admin, `${admin}-if0`, s1, `${s1}-if0`);
  api.connect(s1, `${s1}-mgmt`, mgmt, `${mgmt}-if0`);
  api.connect(auth1, `${auth1}-if0`, mgmt, `${mgmt}-if1`);
  api.connect(auth2, `${auth2}-if0`, mgmt, `${mgmt}-if2`);
  [auth1, auth2].forEach((host, i) => {
    const kind = kinds[i];
    for (const c of [`key ${LAB_KEY}`, "user alice password Alice-lab-15 priv-lvl 15", "user bob password Bob-lab-1 priv-lvl 1", "start"]) api.exec(host, `${kind} ${c}`);
  });
  return { s1, admin, auth1, auth2 };
}

const COMMON = [
  "Accounts on the servers: alice / Alice-lab-15 (priv-lvl 15) and bob / Bob-lab-1 (priv-lvl 1). Example passwords only.",
  "Local account of S1: admin / YourPaSsWoRd",
];

registerLab("tacacs", (api) => {
  const t = topology(api, ["tac_plus", "tac_plus"]);
  api.hint(t.admin, [
    "TACACS+ lab: log in to S1 (192.168.1.1) from here. AUTH1 192.168.100.250 and AUTH2 192.168.100.251 run tac_plus.",
    ...COMMON,
    "1. sshpass -p YourPaSsWoRd ssh admin@192.168.1.1 show version       local account",
    `2. ${SSH} show version       refused: S1 does not know alice yet`,
    `3. On S1: configure terminal → tacacs-server key ${LAB_KEY} → tacacs-server host 192.168.100.250 → aaa authentication login default group tacacs+ local`,
    "4. Try alice again. On S1: show logging. On AUTH1: show logging",
    "5. On S1 (Linux shell): sudo tcpdump -i eth0 -nn tcp port 49       START, REPLY, REQUEST, RESPONSE (body hidden with the key)",
  ]);
  api.finish("TACACS+ Lab — switch logins checked by a server", t.admin);
});

registerLab("radius", (api) => {
  const t = topology(api, ["freeradius", "freeradius"]);
  api.hint(t.admin, [
    "RADIUS lab: log in to S1 (192.168.1.1) from here. AUTH1 192.168.100.250 and AUTH2 192.168.100.251 run FreeRADIUS.",
    ...COMMON,
    "1. sshpass -p YourPaSsWoRd ssh admin@192.168.1.1 show version       local account",
    `2. On S1: configure terminal → radius-server host 192.168.100.250 key ${LAB_KEY} → radius-server statistics enable → aaa authentication login default group radius local`,
    `3. ${SSH} show version`,
    "4. On S1 (Linux shell): show radius       counters of the server. sudo tcpdump -i eth0 -nn -v udp port 1812       the attributes",
  ]);
  api.finish("RADIUS Lab — switch logins checked by a server", t.admin);
});

/** S1 of the aaa lab: TACACS+ first, local accounts when no server answers. */
export const AAA_LAB_SCRIPT = ["configure terminal", `tacacs-server key ${LAB_KEY}`, "tacacs-server host 192.168.100.250", "aaa authentication login default group tacacs+ local", "end"];

registerLab("aaa", (api) => {
  const t = topology(api, ["tac_plus", "freeradius"]);
  api.runCliScript(t.s1, AAA_LAB_SCRIPT);
  api.hint(t.admin, [
    "AAA lab: S1 (192.168.1.1) asks TACACS+ first and uses its local accounts when no server answers.",
    "AUTH1 192.168.100.250 runs tac_plus. AUTH2 192.168.100.251 runs FreeRADIUS (S1 does not use it yet).",
    ...COMMON,
    `1. ${SSH} sudo config vlan add 10       priv-lvl 15 may change S1`,
    "2. sshpass -p Bob-lab-1 ssh bob@192.168.1.1 sudo config vlan add 20       priv-lvl 1 may not",
    "3. sshpass -p YourPaSsWoRd ssh admin@192.168.1.1 show version       refused: AUTH1 answers and does not know admin",
    "4. On AUTH1: tac_plus stop. Then step 3 again: S1 uses the local account",
    "5. On S1 (Linux shell): sudo config aaa accounting tacacs+       then on AUTH1: tac_plus accounting",
  ]);
  api.finish("AAA Lab — TACACS+, RADIUS and local logins", t.admin);
});
