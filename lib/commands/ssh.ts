/**
 * `ssh` to a switch over the simulated TCP stack, and `sshpass`, which gives ssh
 * its password on the command line (the terminal has no hidden prompt).
 *
 * The handshake, the version strings and every segment are real packets, so a
 * missing route, an ACL or a closed port fails as it does with the real ssh.
 * Encryption is not simulated: after the version strings a segment's payload is
 * the text of OPAQUE. What it stands for is used only once that segment has
 * arrived at the switch. Login on the switch: lib/protocols/aaa/login.ts.
 */
import { CommandContext, CommandHandler, CommandResult, OutputLine, err, line, muted } from "./types";
import { isSwitch } from "../models/device";
import { Device } from "../models/device";
import { isValidIpv4 } from "../models/ip";
import { SimEvent } from "../engine/events";
import { SimContext } from "../engine/context";
import { SSH_BANNER, TcpConn, peekTcpStack, tcpClose, tcpConnect, tcpSend } from "../protocols/tcp-stack";
import { aaaRuntime, authLog, peekAaaRuntime } from "../protocols/aaa/client";
import { Account, aaaNotes, accountCommand, authorizeCommand, sshdPassword } from "../protocols/aaa/login";
import { peekFeatureState } from "../models/feature-state";
import { resolveCommand } from "./registry";
import { tokenize } from "./parser";
import { splitPipes } from "./pipe";
import { execute } from "./index";

export const OPAQUE = "SSH (encryption not simulated)";
const WHY = { refused: "Connection refused", timeout: "Connection timed out", "arp-failed": "No route to host", "no-route": "Network is unreachable", "iface-down": "Network is unreachable", "no-src-ip": "Network is unreachable" };
const DEFAULT_USER = "admin";

interface Session {
  client: Device;
  conn: TcpConn;
  server: Device;
  /** The server's end of the connection (its remote address is the client as the switch sees it, after NAT). */
  peer: TcpConn;
}

/** Client → switch. False when the segment did not get there. */
function toServer(sim: SimContext, s: Session): boolean {
  const before = s.peer.rx.length;
  tcpSend(sim, s.client, s.conn, OPAQUE, OPAQUE);
  return s.peer.rx.length > before;
}
function toClient(sim: SimContext, s: Session): boolean {
  const before = s.conn.rx.length;
  tcpSend(sim, s.server, s.peer, OPAQUE, OPAQUE);
  return s.conn.rx.length > before;
}

/** The socket that accepted the client's SYN: the one that has just received the client's version string. */
function acceptedBy(sim: SimContext, client: Device, conn: TcpConn): Session | undefined {
  const ends = () => Object.values(sim.state.devices).flatMap((server) => (peekTcpStack(server)?.conns ?? []).filter((c) => c.listenPort !== undefined).map((peer) => ({ server, peer, had: peer.rx.length })));
  const before = new Map(ends().map((e) => [e.peer, e.had]));
  tcpSend(sim, client, conn, `${SSH_BANNER}\r\n`);
  const hit = ends().find((e) => e.had > (before.get(e.peer) ?? 0));
  return hit && { client, conn, server: hit.server, peer: hit.peer };
}

// ----------------------------------------------------------------- what a user may run

/** Programs that need no root and change nothing. Everything else is run only through sudo. */
const ANY_USER = new Set(["show", "ping", "ping6", "traceroute", "traceroute6", "mtr", "ss", "netstat", "nslookup", "curl", "aclshow", "logger", "docker", "help", "last"]);
const CHANGES = /^(a|add|append|d|del|delete|change|replace|flush|set)$/;

/** Run one command on the switch as this user, with the rights of the user's groups. */
function runAs(ctx: CommandContext, a: Account, command: string): CommandResult {
  const words = tokenize(splitPipes(command)[0]);
  const sudo = words[0] === "sudo";
  const argv = sudo ? words.slice(1) : words;
  const prog = argv[0] ?? "";
  if (prog === "sonic-cli") return { output: [muted("(simulator) sonic-cli over ssh is not simulated; use the show and sudo config commands")] };
  if (!resolveCommand(prog)) return { output: [err(sudo ? `sudo: ${prog}: command not found` : `bash: line 1: ${prog}: command not found`)] };
  // /etc/sudoers (files/image_config/sudoers): %sudo ALL, everybody READ_ONLY_CMDS ("docker ps*" is the one this simulator has)
  if (sudo && !a.sudo && !(prog === "docker" && argv[1] === "ps"))
    return { output: [err("sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper"), err("sudo: a password is required")] };
  if (!sudo) {
    if (prog === "config") return { output: [err("Root privileges are required for this operation")] };
    const readOnly = ANY_USER.has(prog) || (["ip", "arp", "route", "ifconfig", "hostname"].includes(prog) && !argv.slice(1).some((w) => CHANGES.test(w) || w === "-s" || w === "-d" || w === "up" || w === "down") && !(prog === "hostname" && argv[1]));
    if (prog === "ip" && !readOnly) return { output: [err("RTNETLINK answers: Operation not permitted")] };
    if (!readOnly) return { output: [muted(`(simulator) ${prog} over ssh runs only with sudo here`)] };
  }
  const r = execute(command, ctx);
  return r.liveCapture ? { output: [muted("(simulator) a running tcpdump over ssh is not simulated: open the terminal of the switch, or the Capture panel")] } : r;
}

// ----------------------------------------------------------------- ssh

interface Target { user: string; host: string; port: number; command: string }

const USAGE = "usage: ssh [-l login_name] [-p port] [-o option] destination [command [argument ...]]";

function parseArgs(args: string[]): Target | OutputLine[] {
  let user: string | undefined;
  let port = 22;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-l" || a === "-p" || a === "-o") {
      const v = args[++i];
      if (v === undefined) return [err(`option requires an argument -- ${a[1]}`), err(USAGE)];
      if (a === "-l") user = v;
      if (a === "-p") {
        port = Number(v);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return [err(`Bad port '${v}'`)];
      }
      continue; // -o StrictHostKeyChecking=no and the like change nothing here
    }
    if (a.startsWith("-")) return [err(`unknown option -- ${a.slice(1)}`), err(USAGE)];
    const at = a.lastIndexOf("@");
    return { user: at > 0 ? a.slice(0, at) : (user ?? DEFAULT_USER), host: a.slice(at + 1), port, command: args.slice(i + 1).join(" ") };
  }
  return [err(USAGE)];
}

const ctime = (ms: number) => {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} ${String(d.getDate()).padStart(2)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
};

function ssh(args: string[], ctx: CommandContext, password?: string): CommandResult {
  const t = parseArgs(args);
  if (Array.isArray(t)) return { output: t };
  const events: SimEvent[] = [];
  let ip = t.host;
  if (!isValidIpv4(ip)) {
    const dns = ctx.runSim((sim) => sim.runDnsResolve(ctx.device.id, t.host));
    events.push(...dns.events);
    if (!dns.value.ok || !dns.value.address) return { output: [err(`ssh: Could not resolve hostname ${t.host}: Name or service not known`)], events };
    ip = dns.value.address;
  }

  // --- connection and password ---
  type Login = { output: OutputLine[]; session?: Session; account?: Account };
  const login = ctx.runSim((sim): Login => {
    const c = tcpConnect(sim, ctx.device, ip, t.port, { process: "ssh" });
    if (!c.ok) return { output: [err(`ssh: connect to host ${t.host} port ${t.port}: ${WHY[c.reason]}`)] };
    const lost = [err(`Connection closed by ${ip} port ${t.port}`)];
    const s = c.conn.rx.startsWith("SSH-") ? acceptedBy(sim, ctx.device, c.conn) : undefined;
    if (!s) return { output: lost };
    const close = () => tcpClose(sim, ctx.device, c.conn);
    if (!isSwitch(s.server.type)) {
      close();
      return { output: [muted(`(simulator) sshd on ${s.server.name} answers, but logins are simulated only on SONiC switches`)] };
    }
    const from = { ip: s.peer.remoteIp, port: s.peer.remotePort };
    if (!(toServer(sim, s) && toClient(sim, s))) return { output: lost }; // key exchange
    const out: OutputLine[] = [];
    const banner = peekFeatureState<Record<string, string>>(s.server, "cp_banner");
    if (banner?.login) out.push(line(banner.login));
    if (password === undefined) {
      close();
      authLog(sim, s.server, "sshd", "INFO", `Connection closed by authenticating user ${t.user} ${from.ip} port ${from.port} [preauth]`);
      const again = `sshpass -p <password> ssh ${args.join(" ")}`;
      return { output: [...out, line(`${t.user}@${t.host}'s password: `), muted(`(simulator) this terminal has no hidden prompt. Give the password with: ${again}`)] };
    }
    if (!toServer(sim, s)) return { output: [...out, ...lost] };
    const start = sim.now();
    const account = sshdPassword(sim, s.server, t.user, password, from);
    const waited = (sim.now() - start) / 1000;
    sim.resetSteps();
    if (waited >= 1) out.push(muted(`(simulator) the switch took ${waited.toFixed(0)} s to decide: it waited for AAA servers that did not answer`));
    out.push(...aaaNotes(s.server).map((n) => muted(`(simulator) ${n}`)));
    if (!toClient(sim, s)) return { output: [...out, ...lost] };
    if (!account) {
      close();
      authLog(sim, s.server, "sshd", "INFO", `Connection closed by authenticating user ${t.user} ${from.ip} port ${from.port} [preauth]`);
      return { output: [...out, err("Permission denied, please try again.")] };
    }
    if (!t.command) {
      const rt = aaaRuntime(s.server);
      const last = rt.logins.filter((l) => l.user === t.user).pop();
      if (banner?.motd) out.push(line(banner.motd));
      if (last) out.push(line(`Last login: ${ctime(last.atMs)} from ${last.from}`));
      rt.logins.push({ user: t.user, from: from.ip, atMs: sim.wallNow() });
      if (rt.logins.length > 50) rt.logins.shift();
      out.push(muted(`(simulator) logged in on ${s.server.name} as ${t.user} (groups ${account.groups.join(",")}). An interactive remote shell is not simulated: add the command after the address.`));
    }
    return { output: out, session: s, account };
  });
  events.push(...login.events);
  const { output, session, account } = login.value;
  if (!session || !account) return { output, events };

  // --- the remote command ---
  const rhost = session.peer.remoteIp;
  if (t.command) {
    const argv = tokenize(splitPipes(t.command)[0]);
    const asked = ctx.runSim((sim) => {
      if (!toServer(sim, session)) return { refused: "", lost: true };
      const stop = accountCommand(sim, session.server, account, rhost, t.command);
      return { refused: authorizeCommand(sim, session.server, account, rhost, argv), stop };
    });
    events.push(...asked.events);
    if (asked.value.lost) output.push(err(`client_loop: send disconnect: Broken pipe`));
    else if (asked.value.refused) output.push(line(asked.value.refused));
    else {
      const r = runAs({ ...ctx, device: session.server, privileged: undefined }, account, t.command);
      events.push(...(r.events ?? []));
      // The command may have cut the connection (a shut port, a removed address): then its output does not arrive.
      const back = ctx.runSim((sim) => toClient(sim, session));
      events.push(...back.events);
      if (back.value) output.push(...r.output);
      else output.push(err(`client_loop: send disconnect: Broken pipe`));
    }
    if (asked.value.stop) events.push(...ctx.runSim((sim) => asked.value.stop!(sim)).events);
  }
  const end = ctx.runSim((sim) => {
    tcpClose(sim, ctx.device, session.conn);
    authLog(sim, session.server, "sshd", "INFO", `Received disconnect from ${rhost} port ${session.peer.remotePort}:11: disconnected by user`);
    authLog(sim, session.server, "sshd", "INFO", `pam_unix(sshd:session): session closed for user ${t.user}`);
  });
  events.push(...end.events);
  if (!t.command) output.push(line(`Connection to ${t.host} closed.`));
  return { output, events };
}

export const sshCommand: CommandHandler = {
  name: "ssh",
  summary: "Log in to a switch over the simulated network (SSH, TCP/22)",
  usage: "ssh [-l user] [-p port] [user@]<ip> [command]",
  help: [
    "SSH",
    "",
    "Usage:",
    "  ssh [-l user] [-p port] [user@]<ip> [command]",
    "  sshpass -p <password> ssh [user@]<ip> [command]",
    "",
    "The terminal has no hidden password prompt, so give the password with sshpass.",
    "The switch checks it as `config aaa authentication login` says: local account, TACACS+ or RADIUS.",
    "Local account of a SONiC switch: admin, password YourPaSsWoRd (the documented default).",
    "Example:  sshpass -p YourPaSsWoRd ssh admin@192.168.100.1 show version",
    "The connection is real simulated TCP; the encryption is not simulated.",
  ],
  run: (args, ctx) => ssh(args, ctx),
};

export const sshpassCommand: CommandHandler = {
  name: "sshpass",
  summary: "Run ssh with a password from the command line (example passwords only)",
  usage: "sshpass -p <password> ssh [user@]<ip> [command]",
  help: ["SSHPASS", "", "Usage:", "  sshpass -p <password> ssh [user@]<ip> [command]", "", "Use example passwords only: the command line stays visible in the terminal."],
  run(args, ctx) {
    const joined = args[0]?.startsWith("-p") && args[0].length > 2;
    const password = joined ? args[0].slice(2) : args[0] === "-p" ? args[1] : undefined;
    const rest = args.slice(joined ? 1 : 2);
    if (password === undefined || rest[0] !== "ssh") return { output: [err("Usage: sshpass -p <password> ssh [user@]<ip> [command]")] };
    return ssh(rest.slice(1), ctx, password);
  },
};

export const lastCommand: CommandHandler = {
  name: "last",
  summary: "Show the last interactive SSH logins on a switch",
  usage: "last",
  help: ["LAST", "", "Usage:", "  last", "", "Interactive logins only (ssh without a command), as wtmp records them."],
  run(_args, ctx) {
    const logins = peekAaaRuntime(ctx.device)?.logins ?? [];
    return { output: [...logins].reverse().map((l) => line(`${l.user.padEnd(8)} pts/0        ${l.from.padEnd(16)} ${ctime(l.atMs).slice(0, 16)}`)) };
  },
};
