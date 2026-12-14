/**
 * PFC and PFC watchdog in KLISH (qos_pfc.xml, qos_interface.xml; actioner
 * sonic_cli_qos_pfc.py), written to the same state as the Click commands
 * (lib/commands/sonic/qospfc.ts):
 *
 * configure-view
 *   [no] priority-flow-control watchdog polling-interval [<100-3000>]
 *   [no] priority-flow-control watchdog counter-poll
 * configure-if-view
 *   [no] priority-flow-control priority <0-7, list or range>
 *   [no] priority-flow-control asymmetric
 *   priority-flow-control watchdog on detect-time <ms> | restore-time <ms> | action <a> | off
 *   no priority-flow-control watchdog on | restore-time | action
 */
import { err, line } from "../../types";
import { pfcState, WatchdogAction } from "../../sonic/qospfc";
import { registerModal } from "../registry";

const range = (tok: string | undefined, lo: number, hi: number) => (/^\d+$/.test(tok ?? "") && Number(tok) >= lo && Number(tok) <= hi ? Number(tok) : undefined);
const badValue = (what: string, lo: number, hi: number) => ({ output: [err(`%Error: ${what} must be in the range ${lo}..${hi}`)] });

registerModal({
  id: "qospfc-global",
  views: ["configure-view"],
  keywords: ["priority-flow-control"],
  run({ isNo, args, ctx, delegate }) {
    if (args[0]?.toLowerCase() !== "watchdog") return null;
    const sub = args[1]?.toLowerCase();
    const wd = pfcState(ctx.device).pfcwd;
    if (sub === "counter-poll") {
      wd.counterPoll = isNo ? "disable" : "enable";
      return { output: [] };
    }
    if (sub !== "polling-interval") return null;
    if (isNo) {
      delete wd.pollInterval;
      return { output: [] };
    }
    if (!args[2]) return { output: [err("% Watchdog polling-interval value required.")] };
    return { output: delegate(`config pfcwd interval ${args[2]}`) };
  },
});

registerModal({
  id: "qospfc",
  views: ["configure-if-view"],
  keywords: ["priority-flow-control"],
  run({ isNo, args, ctx, ifname, delegate }) {
    const name = ifname ?? "";
    const sub = args[0]?.toLowerCase();

    if (sub === "asymmetric") {
      return { output: delegate(`config pfc asymmetric ${name} ${isNo ? "off" : "on"}`) };
    }

    if (sub === "priority") {
      const st = pfcState(ctx.device);
      const list = args[1] ?? (isNo ? (st.interfaces[name]?.priorities ?? []).join(",") : "");
      if (!list) return isNo ? { output: [] } : { output: [err("% PFC priority value (0-7) required.")] };
      const prios = list.split(",").flatMap((x) => {
        const m = /^([0-7])-([0-7])$/.exec(x);
        return m ? Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => String(Number(m[1]) + i)) : [x];
      });
      // Click validates the value and emits its own usage error.
      return { output: prios.flatMap((p) => delegate(`config pfc priority ${name} ${p} ${isNo ? "off" : "on"}`)) };
    }

    if (sub !== "watchdog" || !name.startsWith("Ethernet")) return null;
    const st = pfcState(ctx.device);
    const ports = (st.pfcwd.ports ??= {});
    const p = ports[name] ?? {};
    const what = args[1]?.toLowerCase();
    const out = [];
    const late = (detect: number) => line(`%Warning: restore_time is less than 2*detect_time(${detect}) on the interface `);
    if (what === "off") {
      delete ports[name];
      return { output: [] };
    } else if (what === "on") {
      if (isNo) delete p.detectionTime;
      else {
        const ms = range(args[3], 100, 5000);
        if (args[2]?.toLowerCase() !== "detect-time" || args[3] === undefined) return { output: [err("%Error: Incomplete command.")] };
        if (ms === undefined) return badValue("Detection time", 100, 5000);
        if (p.restorationTime && p.restorationTime < 2 * ms) out.push(late(ms));
        if (!st.interfaces[name]?.priorities?.length)
          out.push(line("%Warning: Lossless pfc priorities not configured, PFC Watchdog is disabled for this port."), line("          PFC Watchdog should be set after configuring lossless priorities."));
        p.detectionTime = ms;
      }
    } else if (what === "restore-time") {
      if (isNo) delete p.restorationTime;
      else {
        const ms = range(args[2], 100, 60000);
        if (ms === undefined) return args[2] === undefined ? { output: [err("%Error: Incomplete command.")] } : badValue("Restoration time", 100, 60000);
        if (ms < 2 * (p.detectionTime ?? 0)) out.push(late(ms)); // the actioner prints the restoration time here
        p.restorationTime = ms;
      }
    } else if (what === "action") {
      if (isNo) delete p.action;
      else {
        const a = args[2]?.toLowerCase();
        if (a !== "alert" && a !== "drop" && a !== "forward") return { output: [err("%Error: Incomplete command.")] };
        p.action = a satisfies WatchdogAction;
      }
    } else return null;
    if (Object.keys(p).length) ports[name] = p;
    else delete ports[name];
    return { output: out };
  },
});
