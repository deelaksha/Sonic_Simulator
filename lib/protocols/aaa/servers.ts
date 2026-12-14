/**
 * The AAA servers a host can run: tac_plus (TACACS+, TCP/49) and FreeRADIUS
 * (RADIUS, UDP/1812). Users and the shared key are in the device's feature
 * state, written by the `tac_plus` / `freeradius` commands (lib/commands/aaa-servers.ts).
 * Every client address is accepted with the one key.
 *
 * Wrong key, as the real ones do it: tac_plus cannot read the body, logs
 * "(check keys)" and answers ERROR; FreeRADIUS drops the request, because its
 * Message-Authenticator does not match, so the switch times out.
 */
import { SimContext } from "../../engine/context";
import { Device } from "../../models/device";
import { Frame } from "../../models/packet";
import { peekFeatureState } from "../../models/feature-state";
import { registerDaemon } from "../../control/daemon";
import { l4Payload, sendIpv4 } from "../../control/packet";
import { FACILITY, fakePid, logEvent, rfc3164 } from "../../control/syslog";
import { TcpConn, registerTcpService, tcpSend } from "../tcp-stack";
import {
  ACCT_FLAG, ACCT_STATUS, AUTHEN_STATUS, AUTHEN_TYPE, AUTHOR_STATUS, AuthenStart, TACACS_PORT, TYPE, TacacsPacket,
  decodeContinue, decodeRequest, decodeStart, decodeTacacs, encodeAcctReply, encodeAuthorResponse, encodeReply, encodeTacacs, toText,
} from "./tacacs-wire";
import { md5 } from "../snmp-crypto";
import {
  ATTR, CODE, RADIUS_PORT, RadiusAttr, attr, chapPassword, decodeRadius, encodeResponse, int32, messageAuthenticatorOk, revealPassword, utf8,
} from "./radius-wire";

export interface AaaUser {
  password: string;
  privLvl: number;
  /** tac_plus: the only commands the server authorizes (unset = all). */
  cmds?: string[];
}

export interface AaaServerState {
  running: boolean;
  key: string;
  users: Record<string, AaaUser>;
  /** tac_plus accounting file. */
  accounting?: string[];
}

export type AaaServerKind = "tac_plus" | "freeradius";

const running = (d: Device, kind: AaaServerKind): AaaServerState | undefined => {
  const st = peekFeatureState<AaaServerState>(d, kind);
  return st?.running ? st : undefined;
};

const log = (ctx: SimContext, d: Device, kind: AaaServerKind, error: boolean, text: string) =>
  logEvent(d, ctx.wallNow(), error ? "ERR" : "INFO", kind === "tac_plus" ? "tac_plus" : "radiusd", text, { facility: FACILITY.daemon, pid: fakePid(kind) });

// ----------------------------------------------------------------- tac_plus

/** ASCII logins between GETPASS and CONTINUE, by session id (one exchange runs inside one command). */
const asking = new Map<number, AuthenStart>();

function passwordOk(user: AaaUser | undefined, s: AuthenStart): boolean {
  if (!user) return false;
  if (s.authenType === AUTHEN_TYPE.PAP) return toText(s.data) === user.password;
  // CHAP data = id (1) + challenge (n) + response (16)
  const response = s.data.slice(-16);
  return md5([s.data[0], ...utf8(user.password), ...s.data.slice(1, -16)]).every((x, i) => x === response[i]);
}

const LABEL: Record<number, string> = { [TYPE.AUTHEN]: "TACACS+ authentication", [TYPE.AUTHOR]: "TACACS+ authorization", [TYPE.ACCT]: "TACACS+ accounting" };
export const tacacsLabel = (type: number, what: string) => `${LABEL[type]} ${what}`;

function tacacsAnswer(ctx: SimContext, d: Device, st: AaaServerState, conn: TcpConn, p: TacacsPacket): { body: number[]; what: string } | null {
  const say = (error: boolean, text: string) => log(ctx, d, "tac_plus", error, text);
  if (p.type === TYPE.AUTHEN) {
    const verdict = (s: AuthenStart, ok: boolean) => {
      say(false, `login query for '${s.user}' port ${s.port} from ${conn.remoteIp} ${ok ? "accepted" : "rejected"}`);
      return { body: encodeReply(ok ? AUTHEN_STATUS.PASS : AUTHEN_STATUS.FAIL), what: ok ? "REPLY pass" : "REPLY fail" };
    };
    const open = asking.get(p.session);
    if (p.seq > 1 && open) {
      asking.delete(p.session);
      const typed = decodeContinue(p.body);
      if (typed !== null) return verdict(open, st.users[open.user]?.password === typed);
    }
    const s = p.seq === 1 ? decodeStart(p.body) : null;
    if (!s) {
      const what = p.seq === 1 ? "AUTHEN/START" : "AUTHEN/CONT";
      say(true, `${conn.remoteIp}: Invalid ${what} packet (check keys)`);
      return { body: encodeReply(AUTHEN_STATUS.ERROR, `Invalid ${what} packet (check keys)`), what: "REPLY error" };
    }
    if (s.authenType === AUTHEN_TYPE.ASCII) {
      asking.set(p.session, s);
      return { body: encodeReply(AUTHEN_STATUS.GETPASS, "Password: ", true), what: "REPLY getpass" };
    }
    return verdict(s, passwordOk(st.users[s.user], s));
  }
  if (p.type === TYPE.AUTHOR) {
    const r = decodeRequest(p.body);
    if (!r) {
      say(true, `${conn.remoteIp}: Invalid AUTHOR/REQUEST packet (check keys)`);
      return { body: encodeAuthorResponse(AUTHOR_STATUS.ERROR, [], "Invalid AUTHOR/REQUEST packet (check keys)"), what: "RESPONSE error" };
    }
    const user = st.users[r.user];
    const cmd = r.args.find((a) => a.startsWith("cmd="))?.slice(4) ?? "";
    const words = [cmd.split("/").pop()!, ...r.args.filter((a) => a.startsWith("cmd-arg=")).map((a) => a.slice(8))];
    const line = words.join(" ");
    const ok = !!user && (!cmd || !user.cmds || user.cmds.some((c) => line === c || line.startsWith(`${c} `)));
    say(false, `authorization query for '${r.user}' ${cmd ? `cmd '${line}'` : "shell"} from ${conn.remoteIp} ${ok ? "accepted" : "rejected"}`);
    return ok ? { body: encodeAuthorResponse(AUTHOR_STATUS.PASS_ADD, cmd ? [] : [`priv-lvl=${user.privLvl}`]), what: "RESPONSE pass" } : { body: encodeAuthorResponse(AUTHOR_STATUS.FAIL, []), what: "RESPONSE fail" };
  }
  if (p.type === TYPE.ACCT) {
    const r = decodeRequest(p.body.slice(1));
    if (!r) {
      say(true, `${conn.remoteIp}: Invalid ACCT/REQUEST packet (check keys)`);
      return { body: encodeAcctReply(ACCT_STATUS.ERROR, "Invalid ACCT/REQUEST packet (check keys)"), what: "REPLY error" };
    }
    const kind = p.body[0] & ACCT_FLAG.STOP ? "stop" : "start";
    const file = (st.accounting ??= []);
    file.push([rfc3164(ctx.wallNow()), conn.remoteIp, r.user, r.port, r.remAddr, kind, ...r.args].join("\t"));
    if (file.length > 200) file.shift();
    return { body: encodeAcctReply(ACCT_STATUS.SUCCESS), what: "REPLY success" };
  }
  return null;
}

registerTcpService({
  process: "tac_plus",
  port: (d) => (running(d, "tac_plus") ? TACACS_PORT : undefined),
  onData(ctx, d, conn) {
    const st = running(d, "tac_plus")!;
    for (let m = decodeTacacs(conn.rxBytes!, st.key); m; m = decodeTacacs(conn.rxBytes!, st.key)) {
      conn.rxBytes!.splice(0, m.used);
      const p = m.packet;
      const a = tacacsAnswer(ctx, d, st, conn, p);
      if (a) tcpSend(ctx, d, conn, encodeTacacs({ version: p.version, type: p.type, seq: p.seq + 1, session: p.session, body: a.body }, st.key), tacacsLabel(p.type, a.what));
    }
  },
});

// ----------------------------------------------------------------- FreeRADIUS

function radiusInput(ctx: SimContext, d: Device, st: AaaServerState, frame: Frame): void {
  const ip = frame.ipv4!;
  const udp = frame.udp!;
  const req = decodeRadius(Array.from(l4Payload(frame) ?? []));
  if (!req || req.code !== CODE.ACCESS_REQUEST) return;
  if (!messageAuthenticatorOk(req, req.authenticator, st.key)) {
    log(ctx, d, "freeradius", true, `Dropping packet without response because of error: Received packet from ${ip.srcIp} with invalid Message-Authenticator!  (Shared secret is incorrect.)`);
    return;
  }
  const name = toText(attr(req, ATTR.USER_NAME) ?? []);
  const user = st.users[name];
  const hidden = attr(req, ATTR.USER_PASSWORD);
  const chap = attr(req, ATTR.CHAP_PASSWORD);
  const ok =
    !!user &&
    (hidden
      ? revealPassword(hidden, req.authenticator, st.key) === user.password
      : !!chap && chapPassword(chap[0], user.password, attr(req, ATTR.CHAP_CHALLENGE) ?? req.authenticator).every((x, i) => x === chap[i]));
  log(ctx, d, "freeradius", false, `Login ${ok ? "OK" : "incorrect"}: [${name}] (from client ${ip.srcIp} port 0 cli ${toText(attr(req, ATTR.CALLING_STATION_ID) ?? [])})`);
  const attrs: RadiusAttr[] = ok ? [{ type: ATTR.MGMT_PRIVILEGE_LEVEL, value: int32(user.privLvl) }] : [];
  const code = ok ? CODE.ACCESS_ACCEPT : CODE.ACCESS_REJECT;
  sendIpv4(ctx, d, {
    src: ip.dstIp,
    dst: ip.srcIp,
    udp: { sport: udp.dstPort, dport: udp.srcPort },
    payload: encodeResponse(code, req, attrs, st.key),
    summary: `RADIUS ${ok ? "Access-Accept" : "Access-Reject"} id ${req.id}`,
  });
}

/** Requests a switch is waiting on: (device, source port) → the reply's bytes (set when it arrives). */
export const radiusWaiting: { deviceId: string; port: number; reply?: number[] }[] = [];

const CODE_NAME: Record<number, string> = { 1: "Access-Request", 2: "Access-Accept", 3: "Access-Reject" };
const ATTR_NAME: Record<number, string> = {
  1: "User-Name", 2: "User-Password", 3: "CHAP-Password", 4: "NAS-IP-Address", 5: "NAS-Port", 6: "Service-Type", 31: "Calling-Station-Id",
  32: "NAS-Identifier", 60: "CHAP-Challenge", 61: "NAS-Port-Type", 80: "Message-Authenticator", 136: "Management-Privilege-Level",
};
const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, "0")).join("");

function attrText(a: RadiusAttr): string {
  if ([ATTR.USER_NAME, ATTR.NAS_IDENTIFIER, ATTR.CALLING_STATION_ID].includes(a.type as 1)) return toText(a.value);
  if (a.type === ATTR.NAS_IP_ADDRESS) return a.value.join(".");
  if (a.type === ATTR.NAS_PORT_TYPE) return "Virtual";
  if (a.type === ATTR.SERVICE_TYPE) return "Authenticate Only";
  if (a.type === ATTR.NAS_PORT || a.type === ATTR.MGMT_PRIVILEGE_LEVEL) return String(a.value.reduce((n, x) => n * 256 + x, 0));
  return hex(a.value);
}

registerDaemon({
  id: "radius",
  receiveL3(ctx, d, _ingress, frame) {
    if (!frame.udp || !frame.ipv4 || !frame.rawL3) return false;
    const { dstPort } = frame.udp;
    if (!d.interfaces.some((i) => i.ipv4.some((a) => a.address === frame.ipv4!.dstIp))) return false;
    const mine = radiusWaiting.find((w) => w.deviceId === d.id && w.port === dstPort);
    if (mine) {
      mine.reply = Array.from(l4Payload(frame) ?? []);
      return true;
    }
    const st = dstPort === RADIUS_PORT ? running(d, "freeradius") : undefined;
    if (!st) return false;
    radiusInput(ctx, d, st, frame);
    return true;
  },
  // tcpdump print-radius.c
  describe(frame, verbose) {
    if (!frame.udp || !frame.rawL3 || ![frame.udp.srcPort, frame.udp.dstPort].includes(RADIUS_PORT)) return undefined;
    const b = Array.from(l4Payload(frame) ?? []);
    const p = decodeRadius(b);
    if (!p) return undefined;
    const id = `${CODE_NAME[p.code] ?? "Unknown"} (${p.code}), id: 0x${p.id.toString(16).padStart(2, "0")}`;
    if (!verbose) return `RADIUS, ${id} length: ${b.length}`;
    const attrs = p.attrs.map((a) => `\n\t  ${ATTR_NAME[a.type] ?? "Unknown"} Attribute (${a.type}), length: ${a.value.length + 2}, Value: ${attrText(a)}`);
    return `RADIUS, length: ${b.length}\n\t${id}, Authenticator: ${hex(p.authenticator)}${attrs.join("")}`;
  },
});
