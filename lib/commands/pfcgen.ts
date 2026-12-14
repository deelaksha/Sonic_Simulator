/**
 * `pfc_gen.py`: sends PFC pause frames from a host port, as a broken NIC does. The options are
 * those of the script in sonic-mgmt (ansible/roles/test/files/helpers/pfc_gen.py); -g, -m and
 * -r have no counterpart here. lib/protocols/pfc.ts builds and sends the frames.
 */
import { CommandHandler, CommandResult, err, line, muted } from "./types";
import { interfaceByName, isSwitch } from "../models/device";
import { featureState, peekFeatureState } from "../models/feature-state";
import { GEN_KEY, PfcGen } from "../protocols/pfc";

/** Frames per second without -s, where the script sends as fast as the CPU can. */
const FLOOD_PPS = 10_000;

const HELP = [
  "Usage: pfc_gen.py [options]",
  "",
  "Options:",
  "  -i Interface, --interface=Interface   Interface list to send packets, separated by ','",
  "  -p Priority, --priority=Priority      PFC class enable bitmap. (8 = priority 3, 16 = priority 4)",
  "  -t time, --time=time                  Pause time in quanta for enabled class (0-65535)",
  "  -n number, --num=number               Number of packets to be sent (default 1)",
  "  -s interval, --send_pfc_frame_interval=interval",
  `                                        Seconds between frames (default 0: ${FLOOD_PPS} frames/s (simulator))`,
  "  --stop                                (simulator) end the sender, as Ctrl-C does",
  "",
  "(simulator) The command returns at once; the frames go on in the background.",
  "Example, a storm on priority 3 for 60 s:  pfc_gen.py -i eth0 -p 8 -t 65535 -n 600000",
];

export const pfcGenCommand: CommandHandler = {
  name: "pfc_gen.py",
  aliases: ["pfc_gen"],
  summary: "Send PFC pause frames (test tool of sonic-mgmt)",
  usage: "pfc_gen.py -i <interfaces> -p <class bitmap> -t <quanta> [-n <frames>] [-s <interval>]",
  help: HELP,
  run(args, ctx): CommandResult {
    const help = (text: string): CommandResult => ({ output: [err(text), ...HELP.map((t) => line(t))] });
    const running = peekFeatureState<PfcGen>(ctx.device, GEN_KEY);
    if (args.includes("--stop")) {
      if (running) delete ctx.device.config.features![GEN_KEY];
      return { output: [muted(running ? `(simulator) stopped, ${running.left} frames were left` : "(simulator) no sender is running")] };
    }
    if (isSwitch(ctx.device.type)) return { output: [err("pfc_gen.py: run it on a host: the ASIC of a switch sends its own pause frames")] };
    const opt = (short: string, long: string) => {
      const i = args.findIndex((a) => a === short || a === long || a.startsWith(`${long}=`));
      return i < 0 ? undefined : args[i].includes("=") ? args[i].split("=")[1] : args[i + 1];
    };
    if (args.includes("-h") || args.includes("--help")) return { output: HELP.map((t) => line(t)) };
    const int = (v: string | undefined) => (/^\d+$/.test(v ?? "") ? Number(v) : undefined);
    const ifs = opt("-i", "--interface");
    if (!ifs) return help("Need to specify the interface to send PFC/global pause frame packets.");
    const quanta = int(opt("-t", "--time"));
    if (quanta === undefined || quanta > 65535) return help("Quanta is not valid. Need to be in range 0-65535.");
    const enable = int(opt("-p", "--priority"));
    if (enable === undefined || enable > 255) return help("Enable class bitmap is not valid. Need to be in range 0-255.");
    const left = int(opt("-n", "--num") ?? "1");
    const interval = Number(opt("-s", "--send_pfc_frame_interval") ?? 0);
    if (!left || !(interval >= 0)) return help("pfc_gen.py: -n needs a number of packets, -s a number of seconds");
    const ports = ifs.split(",");
    const missing = ports.find((p) => !interfaceByName(ctx.device, p));
    if (missing) return { output: [err("Unable to create socket. Check your permissions: [Errno 19] No such device")] };
    if (running) return { output: [err("pfc_gen.py: (simulator) a sender is running on this host; end it with pfc_gen.py --stop")] };
    const gen: PfcGen = { ports, enable, quanta, intervalMs: interval ? interval * 1000 : 1000 / FLOOD_PPS, left, lastMs: Date.now() };
    featureState<PfcGen>(ctx.device, GEN_KEY, () => gen);
    return { output: [muted(`(simulator) sending ${left} PFC frames in the background, ${((left * gen.intervalMs) / 1000).toFixed(1)} s; pfc_gen.py --stop ends it`)] };
  },
};
