/**
 * Login on a SONiC switch over SSH: what sshd, the TACACS+ name service and the
 * PAM stack do with a user name and a password.
 *
 *   PAM order     sonic-host-services data/templates/common-auth-sonic.j2
 *   accounts      src/tacacs/nss (libnss_tacplus): for a user who is not local it asks a server for
 *                 the privilege level before PAM runs. 15 → groups admin,sudo,docker; 7-14 → netadmin,
 *                 docker; 1-6 → docker. RADIUS takes the level from the Access-Accept (cache_radius).
 *   commands      src/tacacs/bash_tacplus (AAA|authorization), src/tacacs/audisp (AAA|accounting)
 *
 * sshd asks the name service several times in one login; the simulator asks once.
 */
import type { AaaState } from "../../commands/sonic/aaa";
import { SimContext } from "../../engine/context";
import { Device } from "../../models/device";
import { peekFeatureState } from "../../models/feature-state";
import { FACILITY, fakePid, logEvent } from "../../control/syslog";
import { ACCT_FLAG } from "./tacacs-wire";
import { Verdict, aaaRuntime, authLog, peekAaaRuntime, radiusAuthenticate, radiusTargets, tacacsAccount, tacacsAuthenticate, tacacsAuthorize, tacacsTargets } from "./client";
import { isValidIpv4 } from "../../models/ip";

/** The account of a SONiC image, with the password that the SONiC documentation publishes. */
export const LOCAL_USERS: Record<string, { password: string; uid: number }> = { admin: { password: "YourPaSsWoRd", uid: 1000 } };

/** sshd hands PAM this instead of the typed password when the account does not exist. */
const JUNK_PASSWORD = "\b\n\r\x7fINCORRECT";
const MAX_PRIV = 15;

const aaaState = (d: Device) => peekFeatureState<AaaState>(d, "aaa");

export interface Account {
  user: string;
  /** In group sudo. */
  sudo: boolean;
  groups: string[];
  /** Created by a login over TACACS+ / RADIUS. */
  remote: boolean;
  uid: number;
}

function accountOf(d: Device, user: string): Account | undefined {
  const local = LOCAL_USERS[user];
  if (local) return { user, sudo: true, groups: ["admin", "sudo", "docker"], remote: false, uid: local.uid };
  const r = peekAaaRuntime(d)?.users[user];
  if (!r) return undefined;
  const groups = r.level >= MAX_PRIV ? ["admin", "sudo", "docker"] : r.level >= 7 ? ["netadmin", "docker"] : ["docker"];
  return { user, sudo: r.level >= MAX_PRIV, groups, remote: true, uid: r.uid };
}

/** useradd / usermod for a user whose level came from a server. */
function remember(d: Device, user: string, level: number, via: "tacacs+" | "radius"): void {
  const st = aaaRuntime(d);
  const uid = st.users[user]?.uid ?? 1001 + Object.keys(st.users).length;
  st.users[user] = { level, via, uid };
}

/** libnss_tacplus: AUTHOR for a shell; a PASS creates the account with the priv-lvl it carries. */
function nssTacplus(ctx: SimContext, d: Device, user: string, rhost: string): void {
  for (const s of tacacsTargets(d)) {
    const r = tacacsAuthorize(ctx, d, s, user, rhost, ["service=shell", "protocol=ssh", "cmd="]);
    if (r === undefined) {
      authLog(ctx, d, "sshd", "ERR", `nss_tacplus: failed to connect TACACS+ server ${s.ip}`);
      continue;
    }
    if (r === "unavailable") continue;
    if (!r.ok) return;
    const level = Number(r.args.find((a) => /^priv-lvl[=*]/.test(a))?.slice(9) ?? 0);
    if (level < 1 || level > MAX_PRIV) authLog(ctx, d, "sshd", "ERR", `nss_tacplus: TACACS+ user ${user} privilege ${level} invalid`);
    else remember(d, user, level, "tacacs+");
    return;
  }
}

function pamUnix(ctx: SimContext, d: Device, user: string, password: string, rhost: string): "pass" | "fail" | "unknown" {
  if (LOCAL_USERS[user]?.password === password) return "pass";
  const known = !!accountOf(d, user);
  if (!known) authLog(ctx, d, "sshd", "NOTICE", "pam_unix(sshd:auth): check pass; user unknown");
  authLog(ctx, d, "sshd", "NOTICE", `pam_unix(sshd:auth): authentication failure; logname= uid=0 euid=0 tty=ssh ruser= rhost=${rhost} ${known ? ` user=${user}` : ""}`);
  return known ? "fail" : "unknown"; // an account a server created has a locked password
}

/** The stack of common-auth-sonic.j2: a list of modules, in order. */
function pam(ctx: SimContext, d: Device, user: string, password: string, rhost: string): boolean {
  const aaa = aaaState(d);
  const local = () => pamUnix(ctx, d, user, password, rhost);
  const tacacs = tacacsTargets(d).map((s, i) => (): Verdict => {
    if (password !== JUNK_PASSWORD) return tacacsAuthenticate(ctx, d, s, i, user, password, rhost);
    authLog(ctx, d, "PAM-tacplus", "ERR", `auth fail: Password incorrect. user: ${user}`); // the server is not asked
    return "fail";
  });
  const radius = radiusTargets(d).map((s) => (): Verdict => {
    if (s.authType === "mschapv2") return "unavailable"; // PEAP-MSCHAPv2 is not simulated, see aaaNotes
    const r = radiusAuthenticate(ctx, d, s, user, password, rhost);
    if (r.verdict === "pass" && !LOCAL_USERS[user]) remember(d, user, r.privLvl, "radius");
    return r.verdict;
  });
  const stacks: Record<string, (() => Verdict | "unknown")[]> = {
    "local,tacacs+": [local, ...tacacs],
    "tacacs+": user === "root" ? [local] : tacacs,
    "tacacs+,local": [...tacacs, local],
    "local,radius": [local, ...radius],
    "radius,local": user === "root" ? [local] : [...radius, local],
    radius: user === "root" ? [local] : radius,
  };
  // Any other list has no branch in the template: pam_unix alone.
  for (const pamModule of stacks[(aaa?.loginMethods ?? []).join(",")] ?? [local]) {
    const v = pamModule();
    if (v === "pass") return true;
    if (v === "fail" && !aaa?.failthrough) return false; // auth_err=die
  }
  return false;
}

/** One password attempt that has reached sshd. */
export function sshdPassword(ctx: SimContext, d: Device, user: string, password: string, from: { ip: string; port: number }): Account | undefined {
  const methods = aaaState(d)?.loginMethods ?? [];
  if (methods.includes("tacacs+") && !LOCAL_USERS[user] && user !== "root") nssTacplus(ctx, d, user, from.ip);
  const known = !!accountOf(d, user) || user === "root" || methods.includes("radius"); // libnss_radius lets sshd's unknown users through
  if (!known) authLog(ctx, d, "sshd", "INFO", `Invalid user ${user} from ${from.ip} port ${from.port}`);
  const ok = pam(ctx, d, user, known ? password : JUNK_PASSWORD, from.ip);
  const account = ok ? accountOf(d, user) : undefined;
  authLog(ctx, d, "sshd", "INFO", `${account ? "Accepted" : "Failed"} password for ${known ? "" : "invalid user "}${user} from ${from.ip} port ${from.port} ssh2`);
  if (account) authLog(ctx, d, "sshd", "INFO", `pam_unix(sshd:session): session opened for user ${user}(uid=${account.uid}) by (uid=0)`);
  return account;
}

/** Parts of the configuration that a login would use and the simulator does not have. */
export function aaaNotes(d: Device): string[] {
  const methods = aaaState(d)?.loginMethods ?? [];
  const targets = [...(methods.includes("tacacs+") ? tacacsTargets(d) : []), ...(methods.includes("radius") ? radiusTargets(d) : [])];
  const notes = targets.filter((s) => !isValidIpv4(s.ip)).map((s) => `server ${s.ip}: only IPv4 addresses are simulated; it counts as not reachable`);
  if (methods.includes("radius") && radiusTargets(d).some((s) => s.authType === "mschapv2")) notes.push("RADIUS auth-type mschapv2 is not simulated; such a server counts as not reachable (use pap or chap)");
  return notes;
}

// ----------------------------------------------------------------- commands of a session

const fullPath = (cmd: string) => (cmd === "show" || cmd === "config" ? `/usr/local/bin/${cmd}` : `/usr/bin/${cmd}`);

/** bash_tacplus: ask the server for each command of a remote user. Returns the refusal, or undefined = run it. */
export function authorizeCommand(ctx: SimContext, d: Device, a: Account, rhost: string, argv: string[]): string | undefined {
  const methods = aaaState(d)?.authorization ?? [];
  if (!a.remote || !methods.includes("tacacs+")) return undefined;
  const cmd = fullPath(argv[0]);
  const args = [`task_id=${taskId(ctx, d)}`, "protocol=ssh", "service=shell", `cmd=${cmd}`, ...argv.slice(1).map((x) => `cmd-arg=${x}`)];
  let connected = false;
  for (const s of tacacsTargets(d)) {
    const r = tacacsAuthorize(ctx, d, s, a.user, rhost, args);
    if (r === undefined) authLog(ctx, d, "-bash", "ERR", `TACACS+: Failed to connecting to ${s.ip} to request authorization for ${cmd}`);
    else if (r !== "unavailable" && r.ok) return undefined;
    else connected = true;
  }
  if (connected) return `${cmd} authorize failed by TACACS+ with given arguments, not executing`;
  return methods.includes("local") ? undefined : `${cmd} not authorized by TACACS+ with given arguments, not executing`;
}

const taskId = (ctx: SimContext, d: Device) => 1000 + ((aaaRuntime(d).n * 7 + Math.floor(ctx.wallNow())) % 60000);

/** audisp-tacplus: record a command (START, then STOP with the same task id). Returns the function that sends STOP. */
export function accountCommand(ctx: SimContext, d: Device, a: Account, rhost: string, command: string): (later: SimContext) => void {
  const methods = aaaState(d)?.accounting ?? [];
  const id = taskId(ctx, d);
  const send = (c: SimContext, flag: number) => {
    if (methods.includes("tacacs+")) {
      const args = [`${flag === ACCT_FLAG.START ? "start" : "stop"}_time=${Math.floor(c.wallNow() / 1000)}`, `task_id=${id}`, "service=shell", "protocol=ssh", `cmd=${command}`];
      tacacsTargets(d).some((s) => tacacsAccount(c, d, s, flag, a.user, rhost, args)); // first server that answers
    }
    if (methods.includes("local"))
      logEvent(d, c.wallNow(), "INFO", "audisp-tacplus", `Audisp-tacplus: Accounting: user: ${a.user}, tty: ssh, host: ${rhost}, command: ${command}, type: ${flag}, task ID: ${id}`, { facility: FACILITY.authpriv, pid: fakePid("audisp-tacplus") });
  };
  send(ctx, ACCT_FLAG.START);
  return (later) => send(later, ACCT_FLAG.STOP);
}
