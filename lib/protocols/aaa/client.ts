/**
 * The switch side of TACACS+ and RADIUS: the servers as hostcfgd passes them to
 * the PAM modules (sonic-host-services scripts/hostcfgd AaaCfg.modify_conf_file),
 * and one request to one server, as libtac and pam_radius_auth send it.
 */
import type { TacacsState } from "../../commands/sonic/tacacs";
import type { RadiusState } from "../../commands/sonic/radius";
import { SimContext } from "../../engine/context";
import { Device, interfaceByName } from "../../models/device";
import { primaryIpv4 } from "../../models/interface";
import { featureState, peekFeatureState } from "../../models/feature-state";
import { isValidIpv4 } from "../../models/ip";
import { FACILITY, Severity, fakePid, logEvent } from "../../control/syslog";
import { sendIpv4 } from "../../control/packet";
import { md5 } from "../snmp-crypto";
import { TcpConn, allocPort, sourceFor, tcpClose, tcpConnect, tcpSend } from "../tcp-stack";
import {
  AUTHEN_STATUS, AUTHEN_TYPE, AUTHOR_STATUS, ACCT_STATUS, TACACS_PORT, TYPE, TacacsRequest,
  decodeAcctReply, decodeAuthorResponse, decodeReply, decodeTacacs, encodeContinue, encodeRequest, encodeStart, encodeTacacs,
} from "./tacacs-wire";
import { ATTR, CODE, RADIUS_PORT, attr, chapPassword, decodeRadius, encodeAccessRequest, hidePassword, int32, responseOk, utf8 } from "./radius-wire";
import { radiusWaiting, tacacsLabel } from "./servers";

/** Run-time state of login on a switch ("_": not configuration, see sonicdb/persist.ts). */
export interface AaaRuntime {
  /** Requests sent so far: makes session ids and authenticators different. */
  n: number;
  /** Accounts that a login created: privilege level from the server. */
  users: Record<string, { level: number; via: "tacacs+" | "radius"; uid: number }>;
  /** pam_radius_auth statistics per server (COUNTERS_DB RADIUS_SERVER_STATS). */
  radius: Record<string, Record<string, number>>;
  /** wtmp: interactive logins, oldest first. */
  logins: { user: string; from: string; atMs: number }[];
}

export const peekAaaRuntime = (d: Device) => peekFeatureState<AaaRuntime>(d, "_aaa");
export const aaaRuntime = (d: Device) => featureState<AaaRuntime>(d, "_aaa", () => ({ n: 0, users: {}, radius: {}, logins: [] }));

/** 16 bytes that differ for every request (the simulator is deterministic, so not really random). */
function fresh(ctx: SimContext, d: Device): number[] {
  return md5(utf8(`${d.id}/${++aaaRuntime(d).n}/${ctx.wallNow()}`));
}

/** A PAM module's or sshd's log line (facility authpriv / auth). */
export function authLog(ctx: SimContext, d: Device, program: string, severity: Severity, text: string): void {
  logEvent(d, ctx.wallNow(), severity, program, text, { facility: program === "sshd" ? FACILITY.auth : FACILITY.authpriv, pid: fakePid(program) });
}

const addressOf = (d: Device, ifName: string | undefined) => {
  const i = ifName ? interfaceByName(d, ifName) : undefined;
  return i && primaryIpv4(i)?.address;
};

/** Highest priority number first (hostcfgd: sorted(..., key=priority, reverse=True)); equal ones keep their order. */
const byPriority = <T extends { priority: number }>(l: T[]) => l.sort((a, b) => b.priority - a.priority);

export interface TacacsTarget { ip: string; port: number; key: string; authType: string; timeout: number; priority: number; vrf?: string; srcIp?: string }

export function tacacsTargets(d: Device): TacacsTarget[] {
  const st = peekFeatureState<TacacsState>(d, "tacacs");
  const srcIp = addressOf(d, st?.sourceInterface);
  return byPriority(
    (st?.servers ?? []).map((s) => ({
      ip: s.ip, port: s.port ?? TACACS_PORT, key: s.key ?? st!.globalKey ?? "", authType: s.type ?? st!.authType ?? "pap",
      timeout: s.timeout ?? st!.timeout ?? 5, priority: s.priority ?? 1, vrf: s.vrf, srcIp,
    })),
  );
}

export interface RadiusTarget { ip: string; port: number; key: string; authType: string; timeout: number; retransmit: number; priority: number; vrf?: string; srcIp?: string; nasIp?: string; statistics: boolean }

export function radiusTargets(d: Device): RadiusTarget[] {
  const st = peekFeatureState<RadiusState>(d, "radius");
  const g = st?.global ?? {};
  return byPriority(
    (st?.servers ?? []).map((s) => ({
      ip: s.ip, port: s.authPort ?? RADIUS_PORT, key: s.key ?? g.key ?? "", authType: s.authType ?? g["auth-type"] ?? "pap",
      timeout: s.timeout ?? Number(g.timeout ?? 5), retransmit: s.retransmit ?? Number(g.retransmit ?? 3), priority: s.priority ?? 1,
      vrf: s.vrf, srcIp: addressOf(d, s.sourceInterface), nasIp: g["nas-ip"] ?? primaryIpv4(d.interfaces.find((i) => i.management) ?? d.interfaces[0])?.address,
      statistics: g.statistics === "enable",
    })),
  );
}

// ----------------------------------------------------------------- TACACS+

/** "unavailable" = PAM_AUTHINFO_UNAVAIL: no connection, no answer, or an answer that cannot be read. */
export type Verdict = "pass" | "fail" | "unavailable";

const PORT_NAME = "ssh";
const MINOR_ONE = 0xc1; // PAP and CHAP (RFC 8907 §5.4.1); everything else is minor version 0
const MINOR_ZERO = 0xc0;
const SERVICE_PPP = 3; // what libtac sends by default

/** Connect, run one session, close. `what` is undefined when the server could not be reached. */
function withTacacs<T>(ctx: SimContext, d: Device, s: TacacsTarget, timeout: number, run: (c: TcpConn) => T): T | undefined {
  ctx.resetSteps();
  if (!isValidIpv4(s.ip)) return undefined; // host names and IPv6 servers: not simulated (aaaNotes says so)
  const r = tcpConnect(ctx, d, s.ip, s.port, { process: "sshd", srcIp: s.srcIp, vrf: s.vrf, timeoutMs: timeout * 1000, binary: true });
  if (!r.ok) return undefined;
  const v = run(r.conn);
  tcpClose(ctx, d, r.conn);
  return v;
}

/** Send one packet and read the answer's body. "bad" = the answer does not decode with our key. */
function ask<T>(
  ctx: SimContext, d: Device, s: TacacsTarget, c: TcpConn, p: { version: number; type: number; seq: number; session: number; body: number[] }, what: string, decode: (b: number[]) => T | null, timeout: number,
): T | "silent" | "bad" {
  tcpSend(ctx, d, c, encodeTacacs(p, s.key), tacacsLabel(p.type, what));
  const m = decodeTacacs(c.rxBytes!, s.key);
  if (!m) {
    if (!c.reset && !c.timedOut) ctx.advance(timeout * 1000); // connected, but the server says nothing
    return "silent";
  }
  c.rxBytes!.splice(0, m.used);
  return decode(m.packet.body) ?? "bad";
}

const sessionId = (ctx: SimContext, d: Device) => fresh(ctx, d).slice(0, 4).reduce((n, b) => n * 256 + b, 0);

/** pam_tacplus pam_sm_authenticate against one server (login= from auth_type; mschap is sent as PAP, as libtac does). */
export function tacacsAuthenticate(ctx: SimContext, d: Device, s: TacacsTarget, index: number, user: string, password: string, rhost: string): Verdict {
  const log = (text: string) => authLog(ctx, d, "PAM-tacplus", "ERR", text);
  const v = withTacacs<Verdict>(ctx, d, s, s.timeout, (c) => {
    const session = sessionId(ctx, d);
    const ascii = s.authType === "login";
    const chap = s.authType === "chap";
    let data = ascii ? [] : utf8(password);
    if (chap) {
      const challenge = fresh(ctx, d);
      data = [1, ...challenge, ...md5([1, ...utf8(password), ...challenge])];
    }
    const version = ascii ? MINOR_ZERO : MINOR_ONE;
    const start = encodeStart({ action: 1, privLvl: 0, authenType: ascii ? AUTHEN_TYPE.ASCII : chap ? AUTHEN_TYPE.CHAP : AUTHEN_TYPE.PAP, service: SERVICE_PPP, user, port: PORT_NAME, remAddr: rhost, data });
    let r = ask(ctx, d, s, c, { version, type: TYPE.AUTHEN, seq: 1, session, body: start }, "START", decodeReply, s.timeout);
    if (typeof r === "object" && r.status === AUTHEN_STATUS.GETPASS) r = ask(ctx, d, s, c, { version, type: TYPE.AUTHEN, seq: 3, session, body: encodeContinue(password) }, "CONTINUE", decodeReply, s.timeout);
    if (r === "bad") log("tac_authen_read: inconsistent reply body, incorrect key?");
    if (typeof r !== "object" || r.status === AUTHEN_STATUS.ERROR) return "unavailable";
    return r.status === AUTHEN_STATUS.PASS ? "pass" : "fail";
  });
  if (v === undefined) log(`pam_sm_authenticate: connection to srv ${index} failed`);
  return v ?? "unavailable";
}

const request = (user: string, rhost: string, args: string[]): TacacsRequest => ({ method: 6 /* TACACSPLUS */, privLvl: 0, authenType: AUTHEN_TYPE.PAP, service: SERVICE_PPP, user, port: PORT_NAME, remAddr: rhost, args });

/** AUTHOR REQUEST to one server: its answer, "unavailable" (ERROR or unreadable), or undefined when it cannot be reached. */
export function tacacsAuthorize(ctx: SimContext, d: Device, s: TacacsTarget, user: string, rhost: string, args: string[]): { ok: boolean; args: string[] } | "unavailable" | undefined {
  const timeout = Math.min(s.timeout, 5);
  return withTacacs(ctx, d, s, timeout, (c) => {
    const r = ask(ctx, d, s, c, { version: MINOR_ZERO, type: TYPE.AUTHOR, seq: 1, session: sessionId(ctx, d), body: encodeRequest(request(user, rhost, args)) }, "REQUEST", decodeAuthorResponse, timeout);
    if (typeof r !== "object" || r.status === AUTHOR_STATUS.ERROR) return "unavailable";
    return { ok: r.status === AUTHOR_STATUS.PASS_ADD || r.status === AUTHOR_STATUS.PASS_REPL, args: r.args };
  });
}

/** ACCT REQUEST to one server. True = it has recorded it. */
export function tacacsAccount(ctx: SimContext, d: Device, s: TacacsTarget, flags: number, user: string, rhost: string, args: string[]): boolean {
  return (
    withTacacs(ctx, d, s, s.timeout, (c) => {
      const r = ask(ctx, d, s, c, { version: MINOR_ZERO, type: TYPE.ACCT, seq: 1, session: sessionId(ctx, d), body: encodeRequest(request(user, rhost, args), flags) }, "REQUEST", decodeAcctReply, s.timeout);
      return typeof r === "object" && r.status === ACCT_STATUS.SUCCESS;
    }) ?? false
  );
}

// ----------------------------------------------------------------- RADIUS

/** pam_radius_auth against one server: 1 + retransmit requests, `timeout` seconds each. */
export function radiusAuthenticate(ctx: SimContext, d: Device, s: RadiusTarget, user: string, password: string, rhost: string): { verdict: Verdict; privLvl: number } {
  const log = (text: string) => authLog(ctx, d, "pam_radius_auth", "ERR", text);
  const count = (field: string) => {
    if (!s.statistics) return;
    const st = (aaaRuntime(d).radius[s.ip] ??= {});
    st[field] = (st[field] ?? 0) + 1;
  };
  const gone = { verdict: "unavailable" as const, privLvl: 0 };
  const src = isValidIpv4(s.ip) ? (s.srcIp ?? sourceFor(d, s.ip, s.vrf).ip) : undefined;
  if (!src) {
    log(`RADIUS server ${s.ip} failed to respond`);
    return gone;
  }
  const authenticator = fresh(ctx, d);
  const id = authenticator[15];
  const payload = encodeAccessRequest(
    {
      code: CODE.ACCESS_REQUEST,
      id,
      authenticator,
      attrs: [
        { type: ATTR.USER_NAME, value: utf8(user) },
        s.authType === "chap"
          ? { type: ATTR.CHAP_PASSWORD, value: chapPassword(authenticator[0], password, authenticator) }
          : { type: ATTR.USER_PASSWORD, value: hidePassword(password, authenticator, s.key) },
        { type: ATTR.NAS_IP_ADDRESS, value: (s.nasIp ?? src).split(".").map(Number) },
        { type: ATTR.NAS_IDENTIFIER, value: utf8(d.config.hostname) },
        { type: ATTR.NAS_PORT_TYPE, value: int32(5) },
        { type: ATTR.CALLING_STATION_ID, value: utf8(rhost) },
      ],
    },
    s.key,
  );
  const wait: (typeof radiusWaiting)[number] = { deviceId: d.id, port: allocPort(d) };
  radiusWaiting.push(wait);
  try {
    for (let i = 0; i <= s.retransmit && !wait.reply; i++) {
      ctx.resetSteps();
      count("access_requests");
      if (i) count("retried_access_requests");
      sendIpv4(ctx, d, { src, dst: s.ip, udp: { sport: wait.port, dport: s.port }, payload, vrf: s.vrf, summary: `RADIUS Access-Request id ${id}${i ? " (retransmission)" : ""}` });
      if (!wait.reply) ctx.advance(s.timeout * 1000);
    }
  } finally {
    radiusWaiting.splice(radiusWaiting.indexOf(wait), 1);
  }
  if (!wait.reply) {
    count("timeouts");
    log(`RADIUS server ${s.ip} failed to respond`);
    return gone;
  }
  const p = decodeRadius(wait.reply);
  if (!p || p.id !== id || (p.code !== CODE.ACCESS_ACCEPT && p.code !== CODE.ACCESS_REJECT)) {
    count("invalid_packets");
    return gone;
  }
  if (!responseOk(p, authenticator, s.key)) {
    count("bad_authenticators");
    log(`packet from RADIUS server ${s.ip} failed verification: The shared secret is probably incorrect.`);
    return gone;
  }
  const ok = p.code === CODE.ACCESS_ACCEPT;
  count(ok ? "access_accepts" : "access_rejects");
  const lvl = attr(p, ATTR.MGMT_PRIVILEGE_LEVEL);
  return { verdict: ok ? "pass" : "fail", privLvl: lvl ? lvl[lvl.length - 1] : 1 };
}
