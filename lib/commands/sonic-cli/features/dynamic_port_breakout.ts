/**
 * Dynamic port breakout, KLISH (data/device-capture/klish-xml/dynamic_port_breakout.xml,
 * ../port_breakout.xml). The work is done by lib/sonicdb/breakout.ts, as for the Click
 * `config interface breakout`.
 *
 *   sonic(config)# interface breakout port <slot/port>|<Ethernet0> mode <mode>
 *                                        [total-lane-count <n>] [owner <name>] [force]
 *   sonic(config)# no interface breakout port <slot/port> [force]    back to the default mode
 *   sonic(config)# auto-breakout | no auto-breakout                  stored: optics are not simulated
 *   sonic# show interface breakout [port <slot/port> | detail]
 *   sonic# show interface breakout modes|dependencies                in interface-show.ts
 */
import { CommandContext, OutputLine, line, err, muted } from "../../types";
import { registerModal } from "../registry";
import { cpSet, cpUnset, cpGet } from "../config-plane";
import { BREAKOUT_KEY, BreakoutStore, cages, findMode, plainModes } from "../../../models/port-breakout";
import { peekFeatureState } from "../../../models/feature-state";
import { breakOut } from "../../../sonicdb/breakout";
import { ONE_LANE } from "../../sonic/interface";

const ID = "dynamic_port_breakout";

const cageOf = (ctx: CommandContext, port: string) =>
  cages(ctx.device).find((c) => port === `1/${c.index}` || port.toLowerCase() === c.parent.toLowerCase());

registerModal({
  id: ID,
  views: ["configure-view"],
  keywords: ["interface"],
  run({ isNo, args, ctx }) {
    if (args[0]?.toLowerCase() !== "breakout") return null; // not ours (interface <name>, media-fec, ...)
    const t = args.slice(args[1]?.toLowerCase() === "port" ? 2 : 1);
    const port = t[0];
    if (!port) return { output: [err("% Error: Incomplete command")] };
    const cage = cageOf(ctx, port);
    if (!cage) return { output: [err(`%Error: ${port} is not a breakout capable port`)] };
    const opt = (k: string) => t.slice(1).findIndex((x) => x.toLowerCase() === k) + 1;

    let mode = cage.modes[0];
    if (!isNo) {
      const typed = opt("mode") ? t[opt("mode") + 1] : undefined;
      if (!typed) return { output: [err("% Error: Incomplete command")] };
      const found = findMode(cage, typed);
      if (!found) {
        const text = `%Error: Invalid breakout mode "${typed}" for port ${port}. Supported modes: ${plainModes(cage.modes).join(", ")}`;
        return { output: [err(text), ...(cage.lanes === 1 ? [muted(ONE_LANE)] : [])] };
      }
      mode = found.toLowerCase().startsWith(typed.toLowerCase()) ? found : typed.toUpperCase().replace("X", "x");
      const lanes = opt("total-lane-count") || opt("num-lanes");
      if (lanes && Number(t[lanes + 1]) !== cage.lanes) return { output: [err(`%Error: Port ${port} has ${cage.lanes} lanes`)] };
    }
    if (mode === cage.mode) return { output: [] };
    const r = breakOut(ctx.device, ctx.network, cage, mode, opt("force") > 0);
    if ("deps" in r)
      return {
        output: [
          err(`%Error: Port ${port} has dependent configurations:`),
          ...r.deps.map((d) => line(d)),
          line(`Remove them, or add 'force' to the command. See 'show interface breakout dependencies port ${port}'.`),
        ],
      };
    const owner = opt("owner") ? t[opt("owner") + 1] : undefined;
    const entry = peekFeatureState<BreakoutStore>(ctx.device, BREAKOUT_KEY)?.[cage.parent];
    if (owner && entry) entry.owner = owner;
    return {
      output: [
        muted(`Dynamic Port Breakout in-progress, use 'show interface breakout port ${port}' to check status.`),
        ...r.uncabled.map((c) => muted(`(simulator) Cable ${c} was taken out: its lanes have no port of their own now.`)),
      ],
    };
  },
});

// configure-view: `auto-breakout` / `no auto-breakout` (DEVICE_METADATA global).
registerModal({
  id: `${ID}-auto`,
  views: ["configure-view"],
  keywords: ["auto-breakout"],
  run({ isNo, ctx }) {
    if (isNo) {
      cpUnset(ctx.device, ID, "auto_breakout");
      return { output: [] };
    }
    cpSet(ctx.device, ID, "auto_breakout", "ENABLE");
    return { output: [muted("(simulator) saved, but not simulated: ports do not break out by the inserted optics")] };
  },
});

// enable-view: `show interface breakout [port <p> | detail]`.
registerModal({
  id: `${ID}-show`,
  views: ["enable-view"],
  keywords: ["show"],
  run({ args, ctx }) {
    if (args[0]?.toLowerCase() !== "interface" || args[1]?.toLowerCase() !== "breakout") return null; // not ours
    const sub = (args[2] ?? "").toLowerCase();
    if (sub === "modes" || sub === "dependencies") return null; // interface-show
    if (sub === "resources") return { output: [muted("show interface breakout resources: the port limits of the chip are not simulated.")] };

    const st = peekFeatureState<BreakoutStore>(ctx.device, BREAKOUT_KEY) ?? {};
    const port = sub === "port" ? args[3] : undefined;
    const list = cages(ctx.device).filter((c) => (port ? port === `1/${c.index}` : st[c.parent]));
    const auto = cpGet(ctx.device, ID)?.auto_breakout;
    const header: OutputLine[] = auto ? [line(`Auto-breakout: ${auto}`)] : [];
    if (!list.length) return { output: [...header, muted("No port breakout configured")] };

    const dash = line("-".repeat(47));
    if (sub === "detail")
      return {
        output: [
          ...header,
          dash,
          line("Port".padEnd(6) + "Breakout Mode".padEnd(15) + "Lanes".padEnd(8) + "Owner"),
          dash,
          ...list.map((c) => line(`1/${c.index}`.padEnd(6) + c.mode.padEnd(15) + String(c.lanes).padEnd(8) + (st[c.parent].owner ?? "-"))),
        ],
      };
    return {
      output: [
        ...header,
        dash,
        line("Port".padEnd(6) + "Breakout Mode".padEnd(15) + "Status".padEnd(14) + "Interfaces"),
        dash,
        ...list.flatMap((c) => c.ports.map((p, k) => line((k ? " ".repeat(35) : `1/${c.index}`.padEnd(6) + c.mode.padEnd(15) + "Completed".padEnd(14)) + p.name))),
      ],
    };
  },
});
