/**
 * PFC and PFC watchdog (Click). `config pfcwd ...` runs the `pfcwd` program of
 * sonic-utilities (pfcwd/main.py), so both are one function here; outputs are the program's.
 * The state is CONFIG_DB (PFC_WD, PORT_QOS_MAP pfc_enable); lib/protocols/pfcwd.ts runs the
 * watchdog, lib/protocols/pfc.ts the pause frames.
 *
 *   pfcwd start [-a drop|forward|alert] [-r 100-60000] [ports|all] <detection-time 100-5000>
 *   pfcwd stop [ports]   pfcwd interval <100-3000>   pfcwd start_default
 *   pfcwd counter_poll enable|disable   pfcwd big_red_switch enable|disable
 *   pfcwd show config [ports]   pfcwd show stats [-e] [queues]
 *   config pfc asymmetric|priority ...   show pfc asymmetric|priority
 *
 * Asymmetric PFC is stored but not applied, as on a platform whose SAI does not support it.
 */
import { CommandContext, CommandHandler, CommandResult, OutputLine, line, err, muted } from "../types";
import { SonicCmd, SonicFeatureModule, clickGroupUsage, clickUsageError, positional } from "./types";
import { tabulate } from "./counters";
import { pfcwdQueues } from "../../protocols/pfcwd";
import { featureState, peekFeatureState } from "../../models/feature-state";
import { Device, interfaceByName } from "../../models/device";

export type WatchdogAction = "drop" | "forward" | "alert";
type Able = "enable" | "disable";

/** CONFIG_DB PFC_WD|<port> (times in ms), PFC_WD|GLOBAL and FLEX_COUNTER_TABLE|PFCWD. */
export interface PfcwdState {
  ports?: Record<string, { detectionTime?: number; restorationTime?: number; action?: WatchdogAction }>;
  pollInterval?: number;
  bigRedSwitch?: Able;
  counterPoll?: Able;
}

export interface PfcInterface {
  asymmetric?: boolean;
  priorities?: number[];
}

export interface PfcState {
  pfcwd: PfcwdState;
  interfaces: Record<string, PfcInterface>;
}

export const pfcState = (d: Device) => featureState<PfcState>(d, "pfc", () => ({ pfcwd: {}, interfaces: {} }));

function state(ctx: CommandContext): PfcState {
  return pfcState(ctx.device);
}

/** "on"/"off" (case-insensitive) -> boolean; else null. */
function parseOnOff(tok: string | undefined): boolean | null {
  if (tok === undefined) return null;
  const t = tok.toLowerCase();
  if (t === "on") return true;
  if (t === "off") return false;
  return null;
}

/** A whole non-negative integer, else null (rejects "abc" TC-69, "-5" TC-70). */
function parseWholeInt(tok: string | undefined): number | null {
  if (tok === undefined || !/^\d+$/.test(tok)) return null;
  return Number(tok);
}

const ACTIONS: WatchdogAction[] = ["drop", "forward", "alert"];

const USAGE: Record<string, string> = {
  start: "[PORTS]... DETECTION_TIME",
  stop: "[PORTS]...",
  interval: "POLL_INTERVAL",
  start_default: "",
  counter_poll: "COUNTER_POLL:{enable|disable}",
  big_red_switch: "BIG_RED_SWITCH:{enable|disable}",
};
const PFCWD_CMDS: [string, string][] = [
  ["big_red_switch", "Enable/disable BIG_RED_SWITCH mode"],
  ["counter_poll", "Enable/disable counter polling"],
  ["interval", "Set PFC watchdog counter polling interval"],
  ["show", "Show PFC Watchdog information"],
  ["start", "Start PFC watchdog on port(s)."],
  ["start_default", "Start PFC WD by default configurations"],
  ["stop", "Stop PFC watchdog on port(s)"],
];

const physical = (d: Device) => d.interfaces.filter((i) => !i.management && !i.logical && i.name.startsWith("Ethernet")).map((i) => i.name);

/** The `pfcwd` program (pfcwd/main.py). */
function pfcwd(args: string[], ctx: CommandContext): CommandResult {
  const [cmd, ...rest] = args;
  if (!cmd) return { output: clickGroupUsage("pfcwd", "SONiC PFC Watchdog", PFCWD_CMDS) };
  if (cmd === "show") return { output: showPfcwd(rest, ctx) };
  if (!USAGE[cmd]) return { output: clickUsageError("pfcwd", "COMMAND [ARGS]...", `No such command "${cmd}".`) };
  const bad = (text: string): CommandResult => ({ output: clickUsageError(`pfcwd ${cmd}`, USAGE[cmd], text) });
  const inRange = (name: string, v: string | undefined, lo: number, hi: number): number | string => {
    if (v === undefined) return `Missing argument "${name}".`;
    const n = parseWholeInt(v);
    if (n === null) return `Invalid value for "${name}": ${v} is not a valid integer`;
    return n < lo || n > hi ? `Invalid value for "${name}": ${v} is not in the valid range of ${lo} to ${hi}.` : n;
  };
  const wd = state(ctx).pfcwd;
  const all = physical(ctx.device);

  if (cmd === "start") {
    const pos: string[] = [];
    let action: WatchdogAction | undefined;
    let restoration: number | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "-a" || rest[i] === "--action") {
        action = rest[++i] as WatchdogAction;
        if (!ACTIONS.includes(action)) return bad(`Invalid value for "--action" / "-a": invalid choice: ${action}. (choose from ${ACTIONS.join(", ")})`);
      } else if (rest[i] === "-r" || rest[i] === "--restoration-time") {
        const r = inRange("--restoration-time\" / \"-r", rest[++i], 100, 60000);
        if (typeof r === "string") return bad(r);
        restoration = r;
      } else pos.push(rest[i]);
    }
    const detection = inRange("DETECTION_TIME", pos.pop(), 100, 5000);
    if (typeof detection === "string") return bad(detection);
    const unknown = pos.filter((p) => p !== "all" && !all.includes(p));
    if (unknown.length) return { output: [err("Failed to run command, invalid options:"), ...unknown.map((p) => err(p))] };
    const out: OutputLine[] = [];
    if (restoration === undefined) {
      restoration = 2 * detection;
      out.push(line(`restoration time not defined; default to 2 times detection time: ${restoration} ms`));
    }
    for (const port of !pos.length || pos.includes("all") ? all : pos) {
      if (!state(ctx).interfaces[port]?.priorities?.length) out.push(line(`SKIPPED: PFC is not enabled on port: ${port}`));
      else (wd.ports ??= {})[port] = { detectionTime: detection, restorationTime: restoration, ...(action ? { action } : {}) };
    }
    return { output: out };
  }
  if (cmd === "stop") {
    for (const port of rest.length ? rest : all) delete wd.ports?.[port];
    return { output: [] };
  }
  if (cmd === "interval") {
    const n = inRange("POLL_INTERVAL", rest[0], 100, 3000);
    if (typeof n === "string") return bad(n);
    let min = 3000;
    let what = "";
    for (const p of Object.values(wd.ports ?? {})) {
      if ((p.detectionTime ?? min) < min) [min, what] = [p.detectionTime!, "detection time"];
      if ((p.restorationTime ?? min) < min) [min, what] = [p.restorationTime!, "restoration time"];
    }
    if (min < n) return { output: [err(`unable to use polling interval = ${n}ms, value is bigger than one of the configured ${what} values, please choose a smaller polling_interval`)] };
    wd.pollInterval = n;
    return { output: [] };
  }
  if (cmd === "start_default") {
    // It needs DEVICE_METADATA default_pfcwd_status=enable (and DEVICE_NEIGHBOR), which no lab switch has.
    return { output: [muted("(simulator) nothing started: DEVICE_METADATA|localhost default_pfcwd_status is not \"enable\" on this switch")] };
  }
  const able = rest[0];
  const arg = cmd.toUpperCase();
  if (able === undefined) return bad(`Missing argument "${arg}".`);
  if (able !== "enable" && able !== "disable") return bad(`Invalid value for "${arg}": invalid choice: ${able}. (choose from enable, disable)`);
  wd[cmd === "counter_poll" ? "counterPoll" : "bigRedSwitch"] = able;
  return { output: [] };
}

function showPfcwd(args: string[], ctx: CommandContext): OutputLine[] {
  const [what, ...rest] = args;
  if (what === "config") {
    const wd = peekFeatureState<PfcState>(ctx.device, "pfc")?.pfcwd;
    const ports = (rest.length ? rest : physical(ctx.device)).filter((p) => wd?.ports?.[p]);
    const out: OutputLine[] = [];
    if (ports.length && wd!.pollInterval) out.push(line(`Changed polling interval to ${wd!.pollInterval}ms`));
    if (ports.length && wd!.bigRedSwitch) out.push(line(`BIG_RED_SWITCH status is ${wd!.bigRedSwitch}`));
    const rows = ports.map((p) => {
      const c = wd!.ports![p];
      return [p, c.action ?? "drop", c.detectionTime ?? "N/A", c.restorationTime ?? "infinite"];
    });
    return [...out, ...tabulate(["PORT", "ACTION", "DETECTION TIME", "RESTORATION TIME"], rows, "right").map((t) => line(t))];
  }
  if (what === "stats") {
    const empty = rest.some((a) => a === "-e" || a === "--empty");
    const only = positional(rest);
    const rows: string[][] = [];
    for (const name of only.length ? only : physical(ctx.device).flatMap((p) => Array.from({ length: 16 }, (_, q) => `${p}:${q}`))) {
      const [port, q] = name.split(":");
      if (!physical(ctx.device).includes(port) || !(Number(q) < 16)) continue;
      const e = pfcwdQueues(ctx.device).find((x) => x.port === port && x.q === Number(q));
      const n = e ? [[e.detected, e.restored], [e.total.tx, e.total.txDrop], [e.total.rx, e.total.rxDrop], [e.last.tx, e.last.txDrop], [e.last.rx, e.last.rxDrop]].map((x) => x.join("/")) : Array<string>(5).fill("0/0");
      if (empty || n.some((x) => x !== "0/0")) rows.push([name, e?.stormed ? "stormed" : e?.armed ? "operational" : "N/A", ...n]);
    }
    return tabulate(["QUEUE", "STATUS", "STORM DETECTED/RESTORED", "TX OK/DROP", "RX OK/DROP", "TX LAST OK/DROP", "RX LAST OK/DROP"], rows, "right").map((t) => line(t));
  }
  const help = clickGroupUsage("pfcwd show", "Show PFC Watchdog information", [["config", "Show PFC Watchdog configuration"], ["stats", "Show PFC Watchdog stats per queue"]]);
  return what ? clickUsageError("pfcwd show", "COMMAND [ARGS]...", `No such command "${what}".`) : help;
}

export const pfcwdCommand: CommandHandler = {
  name: "pfcwd",
  cli: "sonic",
  summary: "SONiC PFC watchdog: start, stop, show",
  usage: "pfcwd start|stop|interval|counter_poll|big_red_switch|show ...",
  help: [
    "PFCWD",
    "",
    "Usage:",
    "  pfcwd start [-a drop|forward|alert] [-r <restoration ms>] [ports|all] <detection ms>",
    "  pfcwd stop [ports]",
    "  pfcwd interval <100-3000>",
    "  pfcwd counter_poll enable|disable",
    "  pfcwd big_red_switch enable|disable",
    "  pfcwd show config [ports]",
    "  pfcwd show stats [-e] [queues]",
  ],
  run: pfcwd,
};

const config: SonicCmd[] = [
  { path: ["pfcwd"], summary: "Configure PFC watchdog: start, stop, interval, counter_poll, big_red_switch", run: pfcwd },
  {
    path: ["pfc", "asymmetric"],
    summary: "Enable/disable asymmetric PFC on an interface (config interface pfc asymmetric)",
    run(args, ctx): CommandResult {
      const pos = positional(args);
      const ifname = pos[0];
      const onoff = parseOnOff(pos[1]);
      if (!ifname || onoff === null) {
        return { output: [err("Usage: config pfc asymmetric <interface> on|off")] };
      }
      if (!interfaceByName(ctx.device, ifname)) {
        return { output: [err(`config pfc asymmetric: interface ${ifname} not found`)] };
      }
      const st = state(ctx);
      const intf = (st.interfaces[ifname] ??= {});
      intf.asymmetric = onoff;
      const out: OutputLine[] = [muted(`asymmetric PFC ${onoff ? "on" : "off"} on ${ifname}`)];
      // §32 / TC-19: stored in CONFIG_DB but not applied by this platform/SAI.
      if (onoff) {
        out.push(
          err(
            `Warning: asymmetric PFC could not be applied on ${ifname}: not supported by this platform/SAI. Configuration is stored but not active in hardware.`,
          ),
        );
      }
      return { output: out };
    },
  },
  {
    path: ["pfc", "priority"],
    summary: "Enable/disable a PFC lossless priority (0-7) on an interface",
    run(args, ctx): CommandResult {
      const pos = positional(args);
      const ifname = pos[0];
      const prio = parseWholeInt(pos[1]);
      const onoff = parseOnOff(pos[2]);
      if (!ifname || onoff === null || prio === null) {
        return { output: [err("Usage: config pfc priority <interface> <0-7> on|off")] };
      }
      if (!interfaceByName(ctx.device, ifname)) {
        return { output: [err(`config pfc priority: interface ${ifname} not found`)] };
      }
      // TC-67: a single out-of-range priority (valid 0-7) is rejected.
      if (prio < 0 || prio > 7) {
        return { output: [err(`config pfc priority: invalid priority ${prio} (valid range 0-7)`)] };
      }
      const st = state(ctx);
      const intf = (st.interfaces[ifname] ??= {});
      const list = new Set(intf.priorities ?? []);
      if (onoff) list.add(prio);
      else list.delete(prio);
      intf.priorities = [...list].sort((a, b) => a - b);
      return { output: [muted(`PFC priority ${prio} ${onoff ? "on" : "off"} on ${ifname} (now: ${intf.priorities.join(",") || "none"})`)] };
    },
  },
];

function renderAsymmetric(ctx: CommandContext, only?: string): OutputLine[] {
  const intfs = peekFeatureState<PfcState>(ctx.device, "pfc")?.interfaces ?? {};
  const names = Object.keys(intfs)
    .filter((n) => (only ? n === only : true) && intfs[n].asymmetric !== undefined)
    .sort();
  if (names.length === 0) return [muted("No interfaces with asymmetric PFC configured")];
  const out: OutputLine[] = [line(`${"Interface".padEnd(13)}Asymmetric`)];
  for (const n of names) {
    // TC-22: an enabled-but-unsupported interface is tagged NOT APPLIED.
    const val = intfs[n].asymmetric ? "on  (NOT APPLIED -- unsupported by platform)" : "off";
    out.push(line(`${n.padEnd(13)}${val}`));
  }
  return out;
}

function renderPriority(ctx: CommandContext, only?: string): OutputLine[] {
  const intfs = peekFeatureState<PfcState>(ctx.device, "pfc")?.interfaces ?? {};
  const names = Object.keys(intfs)
    .filter((n) => (only ? n === only : true) && (intfs[n].priorities?.length ?? 0) > 0)
    .sort();
  if (names.length === 0) return [muted("No interfaces with PFC priorities configured")];
  const out: OutputLine[] = [line(`${"Interface".padEnd(13)}PFC Priorities`)];
  for (const n of names) out.push(line(`${n.padEnd(13)}${intfs[n].priorities!.join(",")}`));
  return out;
}

const show: SonicCmd[] = [
  { path: ["pfcwd", "config"], summary: "Show pfc watchdog config", run: (a, ctx) => ({ output: showPfcwd(["config", ...a], ctx) }) },
  { path: ["pfcwd", "stats"], summary: "Show pfc watchdog stats", run: (a, ctx) => ({ output: showPfcwd(["stats", ...a], ctx) }) },
  { path: ["pfc", "asymmetric"], summary: "Show asymmetric PFC per interface", run: (a, ctx) => ({ output: renderAsymmetric(ctx, positional(a)[0]) }) },
  { path: ["pfc", "priority"], summary: "Show PFC priorities per interface", run: (a, ctx) => ({ output: renderPriority(ctx, positional(a)[0]) }) },
  {
    path: ["pfc"],
    summary: "Show PFC (asymmetric + priorities) per interface",
    run(_a, ctx): CommandResult {
      return { output: [...renderAsymmetric(ctx), line(""), ...renderPriority(ctx)] };
    },
  },
];

export const qosPfcModule: SonicFeatureModule = { id: "qos-pfc-pfcwd", config, show };
