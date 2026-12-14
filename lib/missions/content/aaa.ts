/**
 * Missions on the AAA labs (lib/labs/aaa-lab.ts): ADMIN 192.168.1.10 logs in to
 * S1 (192.168.1.1) over ssh; AUTH1 192.168.100.250 and AUTH2 192.168.100.251 are
 * the servers. Every check is a real login on a copy of the network.
 */
import { registerMission } from "../registry";
import { CheckCtx } from "../check";
import { LAB_KEY } from "../../labs/aaa-lab";

const PASSWORD: Record<string, string> = { alice: "Alice-lab-15", bob: "Bob-lab-1", admin: "YourPaSsWoRd" };
const ssh = (c: CheckCtx, user: string, cmd: string) => c.shell("ADMIN", `sshpass -p ${PASSWORD[user]} ssh ${user}@192.168.1.1 ${cmd}`);
const canLogIn = (c: CheckCtx, user: string) => /SONiC Software Version/.test(ssh(c, user, "show version"));
const typedLogin = (c: CheckCtx, user: string) => c.typed("ADMIN", new RegExp(`ssh .*${user}@192\\.168\\.(1\\.1|100\\.1)|ssh .*-l ${user}`));
const login = (user: string, cmd = "show version") => `sshpass -p ${PASSWORD[user]} ssh ${user}@192.168.1.1 ${cmd}`;

registerMission({
  id: "tacacs-login",
  labId: "tacacs",
  kind: "mission",
  level: "beginner",
  title: "Log in to a switch with TACACS+",
  summary:
    `S1 knows only its local account. AUTH1 (192.168.100.250) and AUTH2 (192.168.100.251) run TACACS+ with the key ${LAB_KEY}. Make S1 ask them, log in from ADMIN as alice, and keep logins working when a server stops.`,
  objectives: [
    {
      id: "server",
      title: "alice logs in to S1 (192.168.1.1) from ADMIN, checked by a TACACS+ server",
      hints: [
        "On S1 you need three things: the shared key, the server, and the login method list.",
        `configure terminal → tacacs-server key ${LAB_KEY} → tacacs-server host 192.168.100.250 → aaa authentication login default group tacacs+ local`,
        `Then on ADMIN: ${login("alice")}`,
      ],
      check: (c) => typedLogin(c, "alice") && canLogIn(c, "alice"),
    },
    {
      id: "rights",
      title: "bob (priv-lvl 1) can read S1 but cannot change it. Try it from ADMIN",
      hints: [`On ADMIN: ${login("bob")} works. ${login("bob", "sudo config vlan add 20")} is refused, because only priv-lvl 15 is in the group sudo.`],
      check: (c) => typedLogin(c, "bob") && canLogIn(c, "bob") && /a password is required/.test(ssh(c, "bob", "sudo config vlan add 4000")),
    },
    {
      id: "second",
      title: "AUTH1 is stopped, and alice still logs in through AUTH2",
      hints: ["Add 192.168.100.251 as a second tacacs-server host on S1.", "On AUTH1: tac_plus stop. S1 asks the servers in the order of their priority, the highest number first."],
      check: (c) => !/running, TCP/.test(c.shell("AUTH1", "tac_plus status")) && canLogIn(c, "alice"),
    },
  ],
  solution: [
    { device: "S1", klish: ["configure terminal", `tacacs-server key ${LAB_KEY}`, "tacacs-server host 192.168.100.250", "tacacs-server host 192.168.100.251", "aaa authentication login default group tacacs+ local", "end"] },
    { device: "ADMIN", shell: [login("alice"), login("bob"), login("bob", "sudo config vlan add 20")] },
    { device: "AUTH1", shell: ["tac_plus stop"] },
    { device: "ADMIN", shell: [login("alice")] },
  ],
  explanation:
    "sshd on S1 first asks TACACS+ for alice's privilege level (an authorization request). That creates her account on the switch: level 15 is put in the group sudo, lower levels are not. Then PAM sends her password in an authentication START, hidden with the shared key. Servers are tried in priority order, and a server that does not answer is skipped. A server that answers 'fail' ends the login.",
});

registerMission({
  id: "radius-login",
  labId: "radius",
  kind: "mission",
  level: "beginner",
  title: "Log in to a switch with RADIUS",
  summary: `AUTH1 (192.168.100.250) runs FreeRADIUS with the key ${LAB_KEY}. Make S1 use it for logins, with the local accounts as fallback, and read the counters of the server.`,
  objectives: [
    {
      id: "server",
      title: "alice logs in to S1 (192.168.1.1) from ADMIN, checked by RADIUS",
      hints: [
        `On S1: configure terminal → radius-server host 192.168.100.250 key ${LAB_KEY} → aaa authentication login default group radius local`,
        `Then on ADMIN: ${login("alice")}`,
      ],
      check: (c) => typedLogin(c, "alice") && canLogIn(c, "alice"),
    },
    {
      id: "stats",
      title: "S1 has counted an accepted login: show radius",
      hints: ["The switch counts only with radius-server statistics enable. Then log in again and run `show radius` in the Linux shell of S1 (or show radius-server in KLISH)."],
      check: (c) => /access_accepts [1-9]/.test(c.shell("S1", "show radius")),
    },
    {
      id: "fallback",
      title: "AUTH1 is stopped, and the local account admin logs in",
      hints: ["On AUTH1: freeradius stop. The login is slow now: S1 sends the request 4 times and waits 5 s each time, and then it checks the local account."],
      check: (c) => !/running, UDP/.test(c.shell("AUTH1", "freeradius status")) && typedLogin(c, "admin") && canLogIn(c, "admin"),
    },
  ],
  solution: [
    { device: "S1", klish: ["configure terminal", `radius-server host 192.168.100.250 key ${LAB_KEY}`, "radius-server statistics enable", "aaa authentication login default group radius local", "end"] },
    { device: "ADMIN", shell: [login("alice")] },
    { device: "AUTH1", shell: ["freeradius stop"] },
    { device: "ADMIN", shell: [login("admin")] },
  ],
  explanation:
    "RADIUS puts the user name and the hidden password in one UDP request. The answer is an Access-Accept, which also carries the privilege level, or an Access-Reject. UDP does not tell S1 that a server is gone, so S1 repeats the request and waits for the full timeout before it tries the local account.",
});

registerMission({
  id: "aaa-local-fallback",
  labId: "aaa",
  kind: "mission",
  level: "intermediate",
  title: "Who can log in when the server is gone?",
  summary:
    "S1 uses 'tacacs+ local'. See that this does not mean 'either of them': while the server answers, the local account admin is refused. Then take the server away and log in with the local account.",
  objectives: [
    {
      id: "refused",
      title: "With AUTH1 running, try the local account admin from ADMIN: S1 refuses it",
      hints: [`On ADMIN: ${login("admin")}. AUTH1 does not know admin and answers 'fail'. That ends the login.`],
      check: (c) => typedLogin(c, "admin") && /running, TCP/.test(c.shell("AUTH1", "tac_plus status")) && /Permission denied/.test(ssh(c, "admin", "show version")),
    },
    {
      id: "fallback",
      title: "With AUTH1 stopped, admin logs in with the local password",
      hints: ["On AUTH1: tac_plus stop. Then the same ssh command again."],
      check: (c) => !/running, TCP/.test(c.shell("AUTH1", "tac_plus status")) && canLogIn(c, "admin"),
    },
    {
      id: "failthrough",
      title: "AUTH1 runs again, and admin can log in as well as alice",
      hints: [
        "The setting that lets S1 go on to the next method after a 'fail' is called failthrough.",
        "On AUTH1: tac_plus start. On S1: configure terminal → aaa authentication failthrough enable",
      ],
      check: (c) => /running, TCP/.test(c.shell("AUTH1", "tac_plus status")) && canLogIn(c, "admin") && canLogIn(c, "alice"),
    },
  ],
  solution: [
    { device: "ADMIN", shell: [login("admin")], waitMs: 2000 },
    { device: "AUTH1", shell: ["tac_plus stop"], waitMs: 2000 },
    { device: "AUTH1", shell: ["tac_plus start"] },
    { device: "S1", klish: ["configure terminal", "aaa authentication failthrough enable", "end"], waitMs: 2000 },
  ],
  explanation:
    "The list 'tacacs+ local' gives an order. S1 goes to the next method only when the current one cannot answer. A 'fail' from the server is an answer, so without failthrough the login ends there, even with a correct local password. With failthrough, a 'fail' also goes on to the next method. Keep a local account: it is the way in when no server can be reached.",
});

registerMission({
  id: "aaa-trouble-key",
  labId: "aaa",
  kind: "troubleshoot",
  level: "intermediate",
  title: "TACACS+ users are locked out",
  summary: "Since the last change, alice cannot log in to S1 from ADMIN. The local account admin works. AUTH1 is up and answers ping from S1.",
  topology: "ADMIN 192.168.1.10 — Ethernet0 192.168.1.1 S1 eth0 192.168.100.1 — MGMT — AUTH1 192.168.100.250 (tac_plus)",
  expected: "alice logs in through the server. admin is refused while the server answers.",
  inject(api) {
    api.runCliScript(api.deviceId("S1"), ["configure terminal", "tacacs-server key Lab-key-l", "end"]);
  },
  diagnostics: [
    { device: "ADMIN", shell: login("admin"), look: "The local account gets in. While the server answers, S1 does not use its local accounts.", shows: /SONiC Software Version/ },
    { device: "AUTH1", shell: "show logging | tail -2", look: "Does the request reach the server, and what does the server think of it?", shows: /check keys/ },
  ],
  traceHint: "TCP port 49 between S1 and AUTH1 opens and carries data both ways. The server's reply is an error, and S1 cannot read it.",
  rootCause: "The TACACS+ key on S1 is Lab-key-l (a small L at the end). The server has Lab-key-1 (a one).",
  objectives: [
    {
      id: "login",
      title: "alice logs in to S1 from ADMIN",
      hints: [
        "admin gets in, so S1 has given up on the server and uses the local accounts. Why does it not accept the server's answer?",
        "Look at the log of S1 (show logging) and of AUTH1 (show logging) after a login attempt. Then compare `show running-configuration tacacs-server` on S1 with `tac_plus status` on AUTH1.",
        `Both ends must have the same key. On S1: configure terminal → tacacs-server key ${LAB_KEY}`,
      ],
      check: (c) => canLogIn(c, "alice"),
    },
    { id: "server", title: "S1 still uses the server: admin is refused while AUTH1 runs", check: (c) => /running, TCP/.test(c.shell("AUTH1", "tac_plus status")) && /Permission denied/.test(ssh(c, "admin", "show version")) },
  ],
  solution: [
    { device: "ADMIN", shell: [login("alice")] },
    { device: "S1", klish: ["configure terminal", `tacacs-server key ${LAB_KEY}`, "end"] },
    { device: "AUTH1", shell: ["tac_plus stop", "tac_plus start"] },
    { device: "ADMIN", shell: [login("alice")] },
  ],
  explanation:
    "TACACS+ hides the packet body with a pad made from the shared key. With another key the server sees a body whose lengths do not add up. It logs 'check keys' and answers with an error that S1 cannot read either. S1 treats that as 'no server', so it goes on to the local accounts: admin gets in, and alice, who exists only on the server, does not.",
});
