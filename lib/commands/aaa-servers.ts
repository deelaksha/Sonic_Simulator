/**
 * `tac_plus` and `freeradius` on a host: a small front end (simulator
 * convenience) for what the real servers read from tac_plus.conf, clients.conf
 * and users. The servers themselves: lib/protocols/aaa/servers.ts.
 */
import { CommandHandler, CommandResult, err, line, muted } from "./types";
import { isHost } from "../models/device";
import { featureState, peekFeatureState } from "../models/feature-state";
import { AaaServerKind, AaaServerState } from "../protocols/aaa/servers";

function serverCommand(kind: AaaServerKind, title: string, port: string): CommandHandler {
  const tac = kind === "tac_plus";
  const usage = [
    `${kind} start | stop | status`,
    `${kind} key <shared-secret>`,
    `${kind} user <name> password <password> [priv-lvl <1-15>]${tac ? " [cmd \"<command>\"]..." : ""}`,
    `${kind} no user <name>`,
    ...(tac ? ["tac_plus accounting"] : []),
  ];
  return {
    name: kind,
    summary: `Run a ${title} server on this host (simulator front end)`,
    usage: usage[0],
    help: [
      `${kind.toUpperCase()} — ${title} server on ${port}`,
      "",
      "Usage:",
      ...usage.map((u) => `  ${u}`),
      "",
      "Simulator convenience: the real server reads this from its configuration files.",
      "priv-lvl 15 = administrator (group sudo), 1-14 = read only. Default 1.",
      ...(tac ? ["cmd: the only commands the server authorizes for this user (used with `config aaa authorization tacacs+`)."] : []),
      "Every switch may ask this server with the one key. Use example passwords only: they are saved with the lab.",
      "The server's log: show logging",
    ],
    run(args, ctx): CommandResult {
      if (!isHost(ctx.device.type)) return { output: [err(`${kind}: command not found`), muted(`${kind} runs on a server or a PC`)] };
      const st = () => featureState<AaaServerState>(ctx.device, kind, () => ({ running: false, key: "", users: {} }));
      const bad = { output: [err(`Usage: ${usage[0]}`), ...usage.slice(1).map((u) => err(`       ${u}`))] };
      const [verb, name] = args;
      switch (verb) {
        case "start":
          if (!st().key) return { output: [err(`${kind}: set the shared secret first: ${kind} key <shared-secret>`)] };
          st().running = true;
          return { output: [muted(`${kind} listens on ${port}`)] };
        case "stop":
          st().running = false;
          return { output: [muted(`${kind} stopped`)] };
        case "key":
          if (!name) return bad;
          st().key = name;
          return { output: [] };
        case "no":
          if (args[1] !== "user" || !args[2]) return bad;
          if (!st().users[args[2]]) return { output: [err(`${kind}: no user ${args[2]}`)] };
          delete st().users[args[2]];
          return { output: [] };
        case "user": {
          const opt = (k: string) => args.flatMap((a, i) => (a === k && i > 1 && args[i + 1] !== undefined ? [args[i + 1]] : []));
          const [password] = opt("password");
          const privLvl = Number(opt("priv-lvl")[0] ?? 1);
          if (!name || !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(name) || !password) return bad;
          if (!Number.isInteger(privLvl) || privLvl < 0 || privLvl > 15) return { output: [err(`${kind}: priv-lvl must be 0-15`)] };
          const cmds = tac ? opt("cmd") : [];
          st().users[name] = { password, privLvl, ...(cmds.length ? { cmds } : {}) };
          return { output: [] };
        }
        case "accounting":
          if (!tac) return bad;
          return { output: (peekFeatureState<AaaServerState>(ctx.device, kind)?.accounting ?? []).map((l) => line(l)) };
        case undefined:
        case "status": {
          const s = peekFeatureState<AaaServerState>(ctx.device, kind);
          return {
            output: [
              line(`${kind}: ${s?.running ? `running, ${port}` : "not running"}`),
              line(s?.key ? `${kind} key ${s.key}` : "no key set"),
              ...Object.entries(s?.users ?? {}).map(([n, u]) => line(`user ${n.padEnd(12)} priv-lvl ${u.privLvl}${u.cmds ? `  commands: ${u.cmds.join(", ")}` : ""}`)),
            ],
          };
        }
        default:
          return bad;
      }
    },
  };
}

export const tacPlusCommand = serverCommand("tac_plus", "TACACS+", "TCP port 49");
export const freeradiusCommand = serverCommand("freeradius", "RADIUS", "UDP port 1812");
