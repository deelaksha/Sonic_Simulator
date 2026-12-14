/**
 * SRv6 counters: `show srv6 stats [<sid>]` and `sonic-clear srv6counters` (sonic-utilities
 * show/srv6.py, scripts/srv6stat). SIDs are configured in CONFIG_DB (lib/sonicdb/srv6-db.ts)
 * or vtysh (lib/commands/vtysh-srv6.ts); `show` has no other srv6 command in this release.
 */
import { CommandContext, CommandResult, OutputLine, line } from "../types";
import { SonicFeatureModule, clickGroup, clickUsageError } from "./types";
import { featureState, peekFeatureState } from "../../models/feature-state";
import { SRV6_RUNTIME, SidCounters } from "../../protocols/srv6-daemon";
import { Tables } from "../../sonicdb/schema";
import { projectSrv6Counters } from "../../sonicdb/srv6-db";
import { natCompare } from "./arpnd";
import { tabulate } from "./counters";

/** srv6stat's saved values (the user cache of sonic-clear), beside the running counters. */
const SAVED = `${SRV6_RUNTIME}-saved`;

function read(ctx: CommandContext): SidCounters {
  const t: Tables = {};
  projectSrv6Counters(ctx.device, t);
  return Object.fromEntries(
    Object.entries(t.COUNTERS_SRV6_NAME_MAP?.[""] ?? {}).map(([sid, oid]) => {
      const c = t.COUNTERS[String(oid)];
      return [sid, { packets: Number(c.SAI_COUNTER_STAT_PACKETS), bytes: Number(c.SAI_COUNTER_STAT_BYTES) }];
    }),
  );
}

function stats(args: string[], ctx: CommandContext): CommandResult {
  const pos = args.filter((a) => a !== "--verbose");
  const flag = pos.find((a) => a.startsWith("-"));
  if (flag) return { output: clickUsageError("show srv6 stats", "[SID]", `No such option: ${flag}`) };
  if (pos.length > 1) return { output: clickUsageError("show srv6 stats", "[SID]", `Got unexpected extra argument (${pos.slice(1).join(" ")})`) };
  const saved = peekFeatureState<SidCounters>(ctx.device, SAVED) ?? {};
  const rows = Object.entries(read(ctx))
    .filter(([sid]) => !pos[0] || sid === pos[0])
    .sort(([a], [b]) => natCompare(a, b))
    .map(([sid, c]) => {
      // A counter below its saved value was created again: show it as it is.
      const diff = (k: "packets" | "bytes") => (c[k] < (saved[sid]?.[k] ?? 0) ? c[k] : c[k] - (saved[sid]?.[k] ?? 0));
      return [sid, diff("packets"), diff("bytes")];
    });
  const head: OutputLine[] = args.includes("--verbose") ? [line(`Running command: srv6stat${pos[0] ? ` -s ${pos[0]}` : ""}`)] : [];
  return { output: [...head, ...tabulate(["MySID", "Packets", "Bytes"], rows, "left").map((t) => line(t))] };
}

export function clearSrv6Counters(ctx: CommandContext): OutputLine[] {
  const now = read(ctx);
  Object.assign(featureState<SidCounters>(ctx.device, SAVED, () => ({})), now);
  return [];
}

export const srv6Module: SonicFeatureModule = {
  id: "srv6",
  config: [],
  show: [
    clickGroup(["srv6"], "Show SRv6 related information", [["stats", "Show SRv6 counter statistic"]]),
    { path: ["srv6", "stats"], summary: "Show SRv6 counter statistic", run: stats },
  ],
};
