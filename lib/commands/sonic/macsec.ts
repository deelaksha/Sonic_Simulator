/**
 * Click MACsec commands (dockers/docker-macsec/cli/{config,show,clear}/plugins).
 *
 *   config macsec profile add <name> --primary_cak <type-7 hex> --primary_ckn <hex> [options]
 *   config macsec profile del <name>
 *   config macsec port add <port> <profile>  |  config macsec port del <port>
 *   show macsec [<port>] [--profile]
 *   sonic-clear macsec [--clean-cache true]
 *
 * The rows are MACSEC_PROFILE and PORT.macsec; lib/protocols/macsec-daemon.ts runs them
 * once the macsec container is up (`config feature state macsec enabled`: the image
 * ships it disabled, init_cfg.json.j2:111).
 */
import { CommandContext, CommandResult, OutputLine, line, err } from "../types";
import { SonicCmd, SonicFeatureModule, clickGroupUsage, clickUsageError } from "./types";
import { interfaceByName } from "../../models/device";
import { featureState, peekFeatureState } from "../../models/feature-state";
import { logEvent, rfc3339 } from "../../control/syslog";
import { featureEnabled } from "../../protocols/cpu-features";
import { CIPHER_SUITES, MacsecProfile, macsecConfig, peekMacsec } from "../../protocols/macsec";
import { stopPort, validKeys } from "../../protocols/macsec-daemon";
import { projectTables } from "../../sonicdb/project";
import { Row, Tables } from "../../sonicdb/schema";

const sortNat = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

const VALUE_OPTS = ["priority", "cipher_suite", "primary_cak", "primary_ckn", "policy", "replay_window", "rekey_period"];
const FLAGS: Record<string, [string, string]> = {
  "--enable_replay_protect": ["enable_replay_protect", "true"],
  "--disable_replay_protect": ["enable_replay_protect", "false"],
  "--send_sci": ["send_sci", "true"],
  "--no_send_sci": ["send_sci", "false"],
};

const ADD = "config macsec profile add";

function addProfile(args: string[], ctx: CommandContext): OutputLine[] {
  const fail = (msg: string) => clickUsageError(ADD, "<profile_name>", msg);
  const o: Record<string, string> = { priority: "255", cipher_suite: "GCM-AES-128", policy: "security", enable_replay_protect: "false", replay_window: "0", send_sci: "true", rekey_period: "0" };
  let name: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [opt, inline] = args[i].split("=");
    if (FLAGS[opt]) o[FLAGS[opt][0]] = FLAGS[opt][1];
    else if (VALUE_OPTS.includes(opt.slice(2)) && opt.startsWith("--")) {
      const v = inline ?? args[++i];
      if (v === undefined) return fail(`${opt} option requires an argument`);
      o[opt.slice(2)] = v;
    } else if (opt.startsWith("-")) return fail(`no such option: ${opt}`);
    else if (name === undefined) name = args[i];
    else return fail(`Got unexpected extra argument (${args[i]})`);
  }
  const range = (opt: string, max?: number) => {
    if (!/^-?\d+$/.test(o[opt])) return `Invalid value for "--${opt}": ${o[opt]} is not a valid integer`;
    if (Number(o[opt]) < 0 || (max !== undefined && Number(o[opt]) > max)) return `Invalid value for "--${opt}": ${o[opt]} is ${max === undefined ? "smaller than the minimum valid value 0" : `not in the valid range of 0 to ${max}`}.`;
  };
  const choice = (opt: string, of: readonly string[]) => (of.includes(o[opt]) ? undefined : `Invalid value for "--${opt}": invalid choice: ${o[opt]}. (choose from ${of.join(", ")})`);
  const usage =
    range("priority", 255) ?? choice("cipher_suite", CIPHER_SUITES) ??
    (o.primary_cak === undefined ? 'Missing option "--primary_cak".' : undefined) ?? (o.primary_ckn === undefined ? 'Missing option "--primary_ckn".' : undefined) ??
    choice("policy", ["integrity_only", "security"]) ?? range("replay_window", 2 ** 32) ?? range("rekey_period") ?? (name === undefined ? 'Missing argument "<profile_name>".' : undefined);
  if (usage) return fail(usage);

  const cfg = macsecConfig(ctx.device);
  if (cfg.profiles[name!]) return fail(`${name} already exists`);
  const want = o.cipher_suite.includes("128") ? 66 : 130;
  if (o.primary_cak.length !== want) return fail(`Expect the length of CAK is ${want}, but got ${o.primary_cak.length}`);
  for (const k of ["primary_cak", "primary_ckn"]) if (!/^[0-9a-f]+$/i.test(o[k])) return fail(`Expect the ${k} is valid hex string`);
  const row: MacsecProfile = { priority: String(Number(o.priority)), cipher_suite: o.cipher_suite, primary_cak: o.primary_cak, primary_ckn: o.primary_ckn, policy: o.policy };
  if (o.enable_replay_protect === "true" && Number(o.replay_window) > 0) Object.assign(row, { enable_replay_protect: "true", replay_window: String(Number(o.replay_window)) });
  row.send_sci = o.send_sci;
  if (Number(o.rekey_period) > 0) row.rekey_period = String(Number(o.rekey_period));
  cfg.profiles[name!] = row;
  return [];
}

const leaf = (path: string[], summary: string, usageArgs: string, n: number, run: (a: string[], ctx: CommandContext, fail: (m: string) => OutputLine[]) => OutputLine[]): SonicCmd => ({
  path: ["macsec", ...path],
  summary,
  run(args, ctx): CommandResult {
    const cmd = `config macsec ${path.join(" ")}`;
    const fail = (m: string) => clickUsageError(cmd, usageArgs, m);
    const extra = args.find((a) => a.startsWith("-"));
    if (extra) return { output: fail(`no such option: ${extra}`) };
    if (args.length < n) return { output: fail(`Missing argument "${usageArgs.split(" ")[args.length]}".`) };
    if (args.length > n) return { output: fail(`Got unexpected extra argument (${args[n]})`) };
    return { output: run(args, ctx, fail) };
  },
});

const frontPort = (ctx: CommandContext, name: string) => {
  const i = interfaceByName(ctx.device, name);
  return i && !i.logical && !i.management ? i : undefined;
};

const group = (path: string[], help: string, cmds: [string, string][]): SonicCmd => ({
  path,
  summary: help || "MACsec",
  run: (args) => ({ output: args[0] ? clickUsageError(`config ${path.join(" ")}`, "COMMAND [ARGS]...", `No such command "${args[0]}".`) : clickGroupUsage(`config ${path.join(" ")}`, help, cmds) }),
});

const config: SonicCmd[] = [
  group(["macsec"], "MACsec-related configuration tasks", [["port", "Enable MACsec or disable MACsec on the specified port"], ["profile", ""]]),
  group(["macsec", "profile"], "", [["add", "Add MACsec profile"], ["del", "Delete MACsec profile"]]),
  group(["macsec", "port"], "Enable MACsec or disable MACsec on the specified port", [["add", "Add MACsec port"], ["del", "Delete MACsec port"]]),
  { path: ["macsec", "profile", "add"], summary: "Add MACsec profile", run: (args, ctx) => ({ output: addProfile(args, ctx) }) },
  leaf(["profile", "del"], "Delete MACsec profile", "<profile_name>", 1, ([name], ctx, fail) => {
    const cfg = macsecConfig(ctx.device);
    if (!cfg.profiles[name]) return fail(`${name} doesn't exist`);
    const user = Object.keys(cfg.ports).find((p) => cfg.ports[p] === name);
    if (user) return fail(`${name} is being used by port ${user}, Please remove the MACsec from the port firstly`);
    delete cfg.profiles[name];
    return [];
  }),
  leaf(["port", "add"], "Add MACsec port", "<port_name> <profile_name>", 2, ([port, profile], ctx, fail) => {
    const cfg = macsecConfig(ctx.device);
    if (!cfg.profiles[profile]) return fail(`profile ${profile} doesn't exist`);
    if (!frontPort(ctx, port)) return fail(`port ${port} doesn't exist`);
    cfg.ports[port] = profile;
    if (featureEnabled(ctx.device, "macsec") && !validKeys(cfg.profiles[profile])) {
      logEvent(ctx.device, Date.now(), "WARNING", "macsec#macsecmgrd", `:- enableMACsec: The MACsec profile '${profile}' on the port '${port}' loading fail`);
    }
    return [];
  }),
  leaf(["port", "del"], "Delete MACsec port", "<port_name>", 1, ([port], ctx, fail) => {
    const cfg = macsecConfig(ctx.device);
    if (!frontPort(ctx, port)) return fail(`port ${port} doesn't exist`);
    if (!cfg.ports[port]) return [line(`port ${port} has no configured macsec profile`)];
    delete cfg.ports[port];
    stopPort(ctx.device, port, Date.now());
    return [];
  }),
];

// --- show macsec ----------------------------------------------------------------------

/** python-tabulate "simple" without headers; a column of numbers only is right-aligned. */
function tabulate(rows: [string, string][]): string[] {
  const w = [0, 1].map((c) => Math.max(...rows.map((r) => r[c].length)));
  const num = rows.every((r) => /^-?\d+$/.test(r[1]));
  const rule = `${"-".repeat(w[0])}  ${"-".repeat(w[1])}`;
  return [rule, ...rows.map(([k, v]) => `${k.padEnd(w[0])}  ${num ? v.padStart(w[1]) : v}`.trimEnd()), rule];
}

const fields = (r: Row) => Object.entries(r).map(([k, v]) => [k, String(v)] as [string, string]).sort(([a], [b]) => (a < b ? -1 : 1));
const indent = (n: number, lines: string[]) => lines.map((l) => "\t".repeat(n) + l);

/** `sonic-clear macsec`: the counters at that moment, per SA and SAK (a re-used AN with a new key starts from zero). */
interface Cache {
  time: string;
  sas: Record<string, { sak: string; counters: Row }>;
}

function saRow(appl: Tables, counters: Tables, table: string, key: string): { meta: Row; counters: Row } {
  const id = counters.COUNTERS_MACSEC_NAME_MAP?.[""]?.[key] as string | undefined;
  return { meta: appl[table][key], counters: (id && counters.COUNTERS?.[id]) || {} };
}

function showMacsec(args: string[], ctx: CommandContext): OutputLine[] {
  const bad = args.find((a) => a.startsWith("-") && a !== "--profile");
  if (bad) return clickUsageError("show macsec", "[INTERFACE_NAME]", `no such option: ${bad}`);
  const port = args.find((a) => !a.startsWith("-"));
  const out: string[] = [];
  if (args.includes("--profile")) {
    if (port) return [line("Interface name is not valid with profile option")];
    const profiles = peekMacsec(ctx.device)?.profiles ?? {};
    for (const name of Object.keys(profiles).sort(sortNat)) {
      out.push(`MACsec profile : ${name}`, ...indent(1, tabulate(fields(profiles[name]).filter(([k]) => k !== "primary_cak"))));
    }
    return out.map((t) => line(t));
  }
  const appl = projectTables(ctx.device, "APPL_DB");
  const counters = projectTables(ctx.device, "COUNTERS_DB");
  const cache = peekFeatureState<Cache>(ctx.device, "_macsec-cache");
  const under = (table: string, prefix: string) => Object.keys(appl[table] ?? {}).filter((k) => k.startsWith(`${prefix}:`)).sort(sortNat);
  const sa = (table: string, key: string, title: string) => {
    const r = saRow(appl, counters, table, key);
    const base = cache?.sas[key];
    const shown = base && base.sak === r.meta.sak
      ? Object.fromEntries(Object.entries(r.counters).map(([k, v]) => [k, k.startsWith("SAI_MACSEC_SA_STAT") ? String(Number(v) - Number(base.counters[k])) : v]))
      : r.counters;
    out.push(...indent(2, [`${title} (${key.split(":")[2]})`, ...tabulate([...fields(r.meta), ...fields(shown)])]));
  };
  for (const p of Object.keys(appl.MACSEC_PORT_TABLE ?? {}).sort(sortNat)) {
    if (port && p !== port) continue;
    out.push(`MACsec port(${p})`, ...tabulate(fields({ ...appl.MACSEC_PORT_TABLE[p], profile: peekMacsec(ctx.device)!.ports[p] ?? "" })));
    for (const sc of under("MACSEC_EGRESS_SC_TABLE", p)) {
      out.push(...indent(1, [`MACsec Egress SC (${sc.split(":")[1]})`, ...tabulate(fields(appl.MACSEC_EGRESS_SC_TABLE[sc]))]));
      for (const key of under("MACSEC_EGRESS_SA_TABLE", sc)) sa("MACSEC_EGRESS_SA_TABLE", key, "MACsec Egress SA");
    }
    for (const sc of under("MACSEC_INGRESS_SC_TABLE", p)) {
      out.push(`\tMACsec Ingress SC (${sc.split(":")[1]})`);
      for (const key of under("MACSEC_INGRESS_SA_TABLE", sc)) sa("MACSEC_INGRESS_SA_TABLE", key, "MACsec Ingress SA");
    }
  }
  if (cache && out.length) out.unshift(`Last cached time was ${cache.time}`);
  return out.map((t) => line(t));
}

/** `sonic-clear macsec`: later `show macsec` counts from here (the counters themselves keep running). */
export function clearMacsec(args: string[], ctx: CommandContext): OutputLine[] {
  if (args[0] === "--clean-cache" && /^(true|1|yes|y|t)$/i.test(args[1] ?? "")) {
    delete ctx.device.config.features?.["_macsec-cache"];
    return [line("Cleaned cache")];
  }
  if (args.length && args[0] !== "--clean-cache") return [err(`Error: no such option: ${args[0]}`)];
  const appl = projectTables(ctx.device, "APPL_DB");
  const counters = projectTables(ctx.device, "COUNTERS_DB");
  const c = featureState<Cache>(ctx.device, "_macsec-cache", () => ({ time: "", sas: {} }));
  c.time = rfc3339(Date.now()).slice(0, 26).replace("T", " ");
  c.sas = {};
  for (const table of ["MACSEC_EGRESS_SA_TABLE", "MACSEC_INGRESS_SA_TABLE"]) {
    for (const key of Object.keys(appl[table] ?? {})) {
      const r = saRow(appl, counters, table, key);
      c.sas[key] = { sak: String(r.meta.sak), counters: r.counters };
    }
  }
  return [line("Clear MACsec counters")];
}

const show: SonicCmd[] = [{ path: ["macsec"], summary: "Show MACsec sessions, keys and counters", run: (args, ctx) => ({ output: showMacsec(args, ctx) }) }];

export const macsecModule: SonicFeatureModule = { id: "macsec", config, show };
