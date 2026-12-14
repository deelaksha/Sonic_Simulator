/**
 * FRR's `vtysh` on a switch or router: `vtysh -c "command" [-c …]`, and the
 * mode stack of an interactive session (runVtysh; a stack starts with "vtysh").
 *
 * Commands are matched the way FRR matches them (lib/command_match.c): keywords
 * may be shortened while they stay unique, a command not found in a node is
 * tried in its parent node (vtysh.c vtysh_execute_func), and -c stops at the
 * first failing command. IS-IS is configured here (isisd/isis_cli.c) and
 * nowhere else; `show` commands of the other daemons reach the renderers that
 * the `show` command already uses.
 */
import { CommandContext, CommandHandler, OutputLine, err, line, muted } from "./types";
import { isRouter, isSwitch } from "../models/device";
import { featureState, peekFeatureState } from "../models/feature-state";
import { featureEnabled } from "../protocols/cpu-features";
import { isLoopback } from "../protocols/ospf-config";
import { ISIS_KEY, IsisConfig, IsisIfCfg, IsisInstance, Level, LevelMask, METRIC_DEFAULT, PRIORITY_DEFAULT, LSP_GEN_DEFAULT, PerLevel, isisConfig, parseNet } from "../protocols/isis-config";
import { renderIsisDatabase, renderIsisInterfaces, renderIsisNeighbors, renderIsisSummary, renderIsisTopology } from "../protocols/isis-show";
import { vtyshRunningConfig } from "./sonic/runcfg";
import { isValidIpv4 } from "../models/ip";
import { dockerCommand } from "./docker";
import { showCommand } from "./sonic";
import { SRV6_PROMPTS, Srv6Node, srv6Commands, srv6NodeOf } from "./vtysh-srv6";

export interface VtyshResult {
  output: OutputLine[];
  stack: string[];
  toBash?: boolean;
  failed?: boolean;
}

type Node = "view" | "config" | "interface" | "isis" | Srv6Node;
/** Named values of the matched syntax; `words` is the whole command with its keywords in full. */
type Args = Record<string, string | undefined>;
export interface Reply {
  output?: OutputLine[];
  /** Mode entered, e.g. "if:Ethernet0". */
  enter?: string;
  failed?: boolean;
}
export interface Cmd {
  node: Node;
  /** FRR syntax: keyword, <a|b>:name, (lo-hi):name, WORD:name, A.B.C.D[/M]:name, [optional …]. */
  syntax: string;
  run(a: Args, ctx: CommandContext, top: string): Reply;
}

// --- matching -----------------------------------------------------------------------

/** Every form of a command: optional groups present or absent. */
function variants(syntax: string): string[][] {
  const toks = syntax.replace(/([[\]])/g, " $1 ").trim().split(/\s+/);
  const seq = (from: number): [string[][], number] => {
    let out: string[][] = [[]];
    let i = from;
    for (; i < toks.length && toks[i] !== "]"; i++) {
      if (toks[i] === "[") {
        const [inner, end] = seq(i + 1);
        out = out.flatMap((o) => [o, ...inner.map((x) => [...o, ...x])]);
        i = end;
      } else out = out.map((o) => [...o, toks[i]]);
    }
    return [out, i];
  };
  return seq(0)[0];
}

/** How a typed word fits a syntax token: 3 exact keyword, 2 shortened keyword, 1 variable, 0 not. */
function fit(tok: string, typed: string): { rank: number; value: string } {
  const [spec, name] = tok.split(":");
  const range = spec.match(/^\((\d+)-(\d+)\)$/);
  const ok = (b: boolean) => ({ rank: b ? 1 : 0, value: typed });
  if (range) return ok(/^\d+$/.test(typed) && Number(typed) >= Number(range[1]) && Number(typed) <= Number(range[2]));
  if (spec === "A.B.C.D") return ok(isValidIpv4(typed));
  if (spec === "A.B.C.D/M") {
    const [ip, len, more] = typed.split("/");
    return ok(isValidIpv4(ip) && /^\d+$/.test(len ?? "") && Number(len) <= 32 && more === undefined);
  }
  if (name && !spec.startsWith("<")) return ok(true);
  const words = spec.startsWith("<") ? spec.slice(1, -1).split("|") : [spec];
  if (words.includes(typed)) return { rank: 3, value: typed };
  const hits = words.filter((w) => w.startsWith(typed));
  return hits.length === 1 ? { rank: 2, value: hits[0] } : { rank: 0, value: typed };
}

type Match = { cmd: Cmd; args: Args } | "ambiguous" | "incomplete" | undefined;

function match(node: Node, words: string[]): Match {
  let best: { cmd: Cmd; ranks: number[]; keywords: string; args: Args }[] = [];
  let incomplete = false;
  for (const { cmd, forms } of TABLE) {
    if (cmd.node !== node) continue;
    for (const form of forms) {
      if (form.length < words.length) continue;
      const fits = words.map((w, i) => fit(form[i], w));
      if (fits.some((f) => !f.rank)) continue;
      if (form.length > words.length) {
        incomplete = true;
        continue;
      }
      const args: Args = { words: fits.map((f) => f.value).join(" ") };
      form.forEach((t, i) => {
        const name = t.split(":")[1];
        if (name) args[name] = fits[i].value;
      });
      const m = { cmd, ranks: fits.map((f) => f.rank), keywords: fits.filter((f) => f.rank > 1).map((f) => f.value).join(" "), args };
      const d = best.length ? m.ranks.reduce((r, x, i) => r || x - best[0].ranks[i], 0) : 1;
      if (d > 0) best = [m];
      else if (d === 0) best.push(m);
    }
  }
  if (!best.length) return incomplete ? "incomplete" : undefined;
  return best.some((m) => m.keywords !== best[0].keywords) ? "ambiguous" : best[0];
}

// --- configuration (isisd/isis_cli.c, isis_nb_config.c) ---------------------------------

const failed = (msg: string): Reply => ({ output: ["% Configuration failed.", "", "Error type: validation", ...`Error description: ${msg}`.split("\n")].map((t) => err(t)), failed: true });
const yang = (msg: string) => failed(`YANG error(s):\n Error: ${msg}`);

/** The `must` statements of frr-isisd.yang that commands here can break. */
function validate(c: IsisConfig): Reply | undefined {
  const i = c.instance;
  if (!i) return undefined;
  if (i.metricStyle === "narrow" && Object.values(c.ifs).some((x) => x.tag === i.tag && x.metric?.some((m) => m > 63)))
    return yang(`Must condition ". < 64 or not(/frr-isisd:isis/instance[area-tag = current()/../../area-tag]/metric-style) or /frr-isisd:isis/instance[area-tag = current()/../../area-tag]/metric-style != 'narrow'" not satisfied.`);
  if (i.isType && i.isType !== 3 && [...(i.redistribute ?? []), ...(i.defaultInfo ?? [])].some((r) => r.level !== i.isType))
    return yang(`Must condition "(. != "level-1-2") and ((../../../is-type = "level-1-2") or (. = ../../../is-type))" not satisfied.`);
  return undefined;
}

/** One transaction: change a copy, validate it, make it the running configuration. */
function edit(ctx: CommandContext, change: (c: IsisConfig) => Reply | void): Reply {
  const next = structuredClone(isisConfig(ctx.device) ?? { ifs: {} }) as IsisConfig;
  const r = change(next);
  if (r?.failed) return r;
  const bad = validate(next);
  if (bad) return bad;
  const store = featureState<IsisConfig>(ctx.device, ISIS_KEY, () => ({ ifs: {} }));
  store.instance = next.instance;
  store.ifs = next.ifs;
  if (!next.instance && !Object.keys(next.ifs).length) delete ctx.device.config.features![ISIS_KEY];
  return r ?? {};
}

const MASK: Record<string, LevelMask> = { "level-1": 1, "level-2-only": 2, "level-1-2": 3 };
const levelOf = (t: string | undefined) => Number(t!.slice(-1)) as Level;

/** Set a per-level value for one or both levels; undefined restores the default. */
function perLevel(old: PerLevel | undefined, level: string | undefined, value: number | undefined, dflt: number): PerLevel | undefined {
  const v: PerLevel = old ? [...old] : [dflt, dflt];
  for (const i of level ? [levelOf(level) - 1] : [0, 1]) v[i] = value ?? dflt;
  return v[0] === dflt && v[1] === dflt ? undefined : v;
}

const cmds: Cmd[] = [];
const add = (node: Node, syntax: string, run: Cmd["run"]) => cmds.push({ node, syntax, run });

const LEVEL = "<level-1|level-2>:level";
const TYPE = "<level-1|level-1-2|level-2-only>:type";

add("config", "interface WORD:name [vrf default]", (a) => ({ enter: `if:${a.name}` }));
add("config", "router isis WORD:tag [vrf default]", (a, ctx) => {
  const tag = isisConfig(ctx.device)?.instance?.tag;
  if (tag !== undefined && tag !== a.tag) return { output: [err(`% The simulator runs one IS-IS instance: remove "router isis ${tag}" first.`)], failed: true };
  return { ...edit(ctx, (c) => void (c.instance ??= { tag: a.tag!, nets: [] })), enter: `isis:${a.tag}` };
});
add("config", "no router isis WORD:tag [vrf default]", (a, ctx) =>
  isisConfig(ctx.device)?.instance?.tag !== a.tag ? { output: [line(`ISIS area ${a.tag} not found.`)], failed: true } : edit(ctx, (c) => void delete c.instance),
);

/** A command of `router isis`. */
const router = (syntax: string, change: (i: IsisInstance, a: Args) => Reply | void) => add("isis", syntax, (a, ctx) => edit(ctx, (c) => change(c.instance!, a)));

const NET = /^[0-9a-f]{2}(\.[0-9a-f]{4}){3,9}\.[0-9a-f]{2}$/i;
router("net WORD:net", (i, a) => {
  const net = a.net!;
  if (!NET.test(net)) return yang(`Unsatisfied pattern - "${net}" does not conform to "[a-fA-F0-9]{2}(\\.[a-fA-F0-9]{4}){3,9}\\.[a-fA-F0-9]{2}".`);
  if (!net.endsWith(".00")) return failed("nsel byte (last byte) in area address must be 0");
  if (i.nets.length && parseNet(i.nets[0]).sysid !== parseNet(net).sysid) return failed("System ID must not change when defining additional area addresses");
  if (!i.nets.includes(net)) i.nets.push(net);
});
router("no net WORD:net", (i, a) => void (i.nets = i.nets.filter((n) => n !== a.net)));
router(`is-type ${TYPE}`, (i, a) => void (i.isType = MASK[a.type!] === 3 ? undefined : MASK[a.type!]));
router(`no is-type [${TYPE}]`, (i) => void delete i.isType);
router("metric-style <narrow|transition|wide>:style", (i, a) => void (i.metricStyle = a.style === "wide" ? undefined : (a.style as "narrow")));
router("no metric-style [<narrow|transition|wide>:style]", (i) => void delete i.metricStyle);
router("set-overload-bit", (i) => void (i.overload = true));
router("no set-overload-bit", (i) => void delete i.overload);
router("log-adjacency-changes", (i) => void (i.logAdjacencyChanges = true));
router("no log-adjacency-changes", (i) => void delete i.logAdjacencyChanges);
router(`lsp-gen-interval [${LEVEL}] (1-120):n`, (i, a) => void (i.lspGen = perLevel(i.lspGen, a.level, Number(a.n), LSP_GEN_DEFAULT)));
router(`no lsp-gen-interval [${LEVEL}] [(1-120):n]`, (i, a) => void (i.lspGen = perLevel(i.lspGen, a.level, undefined, LSP_GEN_DEFAULT)));
for (const [word, key] of [["area-password", "areaPassword"], ["domain-password", "domainPassword"]] as const) {
  const pw = "<clear|md5>:kind WORD:pw [authenticate snp <send-only|validate>:snp]";
  router(`${word} ${pw}`, (i, a) => void (i[key] = { type: a.kind as "md5", password: a.pw!, ...(a.snp ? { snp: a.snp as "validate" } : {}) }));
  router(`no ${word} [${pw}]`, (i) => void delete i[key]);
}
const ORIGINATE = `default-information originate ipv4 ${LEVEL} [<always>:always] [metric (0-16777215):n]`;
router(ORIGINATE, (i, a) => {
  const rest = (i.defaultInfo ?? []).filter((o) => o.level !== levelOf(a.level));
  i.defaultInfo = [...rest, { level: levelOf(a.level), ...(a.always ? { always: true } : {}), ...(Number(a.n) ? { metric: Number(a.n) } : {}) }].sort((x, y) => x.level - y.level);
});
router(`no ${ORIGINATE}`, (i, a) => void (i.defaultInfo = (i.defaultInfo ?? []).filter((o) => o.level !== levelOf(a.level))));
const REDIST = `redistribute ipv4 <connected|static|ospf|bgp>:proto ${LEVEL} [metric (0-16777215):n]`;
router(REDIST, (i, a) => {
  const rest = (i.redistribute ?? []).filter((r) => r.protocol !== a.proto || r.level !== levelOf(a.level));
  i.redistribute = [...rest, { protocol: a.proto!, level: levelOf(a.level), ...(Number(a.n) ? { metric: Number(a.n) } : {}) }];
});
router(`no ${REDIST}`, (i, a) => void (i.redistribute = (i.redistribute ?? []).filter((r) => r.protocol !== a.proto || r.level !== levelOf(a.level))));

add("interface", "ip router isis WORD:tag [vrf default]", (a, ctx, top) =>
  edit(ctx, (c) => {
    const name = top.slice(3);
    if (c.ifs[name] && c.ifs[name].tag !== a.tag) return failed("Changing area tag is not allowed");
    c.ifs[name] ??= { tag: a.tag! };
  }),
);
add("interface", "no ip router isis [WORD:tag]", (_a, ctx, top) => edit(ctx, (c) => void delete c.ifs[top.slice(3)]));

/** An `isis …` interface command; without `ip router isis` the circuit has no area tag and the commit fails. */
const circuit = (syntax: string, change: (c: IsisIfCfg, a: Args, ctx: CommandContext, name: string) => Reply | void) =>
  add("interface", syntax, (a, ctx, top) =>
    edit(ctx, (c) => {
      const cfg = c.ifs[top.slice(3)];
      if (cfg) return change(cfg, a, ctx, top.slice(3));
      return syntax.startsWith("no ") ? undefined : yang('Mandatory node "area-tag" instance does not exist.');
    }),
  );
circuit(`isis circuit-type ${TYPE}`, (c, a) => void (c.circuitType = MASK[a.type!] === 3 ? undefined : MASK[a.type!]));
circuit(`no isis circuit-type [${TYPE}]`, (c) => void delete c.circuitType);
circuit("isis network point-to-point", (c, _a, ctx, name) => {
  const iface = ctx.device.interfaces.find((i) => i.name === name);
  if (iface && isLoopback(iface)) return failed("Cannot change network type on loopback interface");
  c.p2p = true;
});
circuit("no isis network point-to-point", (c) => void delete c.p2p);
circuit("isis passive", (c) => void (c.passive = true));
circuit("no isis passive", (c) => void delete c.passive);
circuit("isis hello padding [<during-adjacency-formation>:when]", (c, a) => void (c.padding = a.when ? "adjacency" : undefined));
circuit("no isis hello padding", (c) => void (c.padding = "none"));
circuit("isis three-way-handshake", (c) => void delete c.noThreeWay);
circuit("no isis three-way-handshake", (c) => void (c.noThreeWay = true));
circuit("isis password <md5|clear>:kind WORD:pw", (c, a) => void (c.password = { type: a.kind as "md5", password: a.pw! }));
circuit("no isis password [<md5|clear>:kind WORD:pw]", (c) => void delete c.password);
for (const [word, key, range, dflt, levelLast] of [
  ["metric", "metric", "(0-16777215)", METRIC_DEFAULT, false],
  ["hello-interval", "hello", "(1-600)", 3, false],
  ["hello-multiplier", "mult", "(2-100)", 10, false],
  ["priority", "priority", "(0-127)", PRIORITY_DEFAULT, true],
  ["csnp-interval", "csnp", "(1-600)", 10, true],
  ["psnp-interval", "psnp", "(1-120)", 2, true],
] as const) {
  circuit(levelLast ? `isis ${word} ${range}:n [${LEVEL}]` : `isis ${word} [${LEVEL}] ${range}:n`, (c, a) => void (c[key] = perLevel(c[key], a.level, Number(a.n), dflt)));
  circuit(levelLast ? `no isis ${word} [${range}:n] [${LEVEL}]` : `no isis ${word} [${LEVEL}] [${range}:n]`, (c, a) => void (c[key] = perLevel(c[key], a.level, undefined, dflt)));
}

// --- show --------------------------------------------------------------------------------------

const text = (l: string[]): Reply => ({ output: l.map((t) => line(t)) });
const VRF = "[vrf default]";
add("view", `show isis ${VRF} neighbor`, (_a, ctx) => text(renderIsisNeighbors(ctx.device, Date.now(), false)));
add("view", `show isis ${VRF} neighbor detail`, (_a, ctx) => text(renderIsisNeighbors(ctx.device, Date.now(), true)));
add("view", `show isis ${VRF} neighbor WORD:id`, (a, ctx) => text(renderIsisNeighbors(ctx.device, Date.now(), true, a.id)));
add("view", `show isis ${VRF} interface`, (_a, ctx) => text(renderIsisInterfaces(ctx.device, false)));
add("view", `show isis ${VRF} interface detail`, (_a, ctx) => text(renderIsisInterfaces(ctx.device, true)));
add("view", `show isis ${VRF} interface WORD:name`, (a, ctx) => text(renderIsisInterfaces(ctx.device, true, a.name)));
add("view", `show isis ${VRF} database [<detail>:detail] [WORD:id]`, (a, ctx) => text(renderIsisDatabase(ctx.device, Date.now(), !!a.detail, a.id)));
add("view", `show isis ${VRF} topology [${LEVEL}]`, (a, ctx) => text(renderIsisTopology(ctx.device, a.level ? levelOf(a.level) : undefined)));
add("view", `show isis ${VRF} summary`, (_a, ctx) => text(renderIsisSummary(ctx.device, Date.now())));
add("view", "show running-config", (_a, ctx) => {
  const r = text(vtyshRunningConfig(ctx.device, false));
  const ospf = Object.keys(ctx.device.config.features ?? {}).some((k) => /^ospf6?(:|$)/.test(k) && peekFeatureState(ctx.device, k));
  return ospf ? { output: [...r.output!, muted("(the simulator does not list OSPF here: use `show ip ospf` / KLISH `show running-configuration`)")] } : r;
});

/** Renderers that the `show` command has in FRR's format: the matched words go to it, shortened keywords in full. */
for (const syntax of [
  "show ip route [vrf WORD:vrf] [<connected|static|ospf|isis|bgp|summary>:what]",
  "show ip route [vrf WORD:vrf] A.B.C.D:ip",
  "show ip route [vrf WORD:vrf] A.B.C.D/M:net",
  "show ipv6 route",
  "show ip ospf [vrf WORD:vrf] [<neighbor|interface|database|route>:what]",
  "show ip ospf [vrf WORD:vrf] interface WORD:name",
  "show ipv6 ospf6 [<neighbor|interface|database>:what]",
  "show [ip] bgp [vrf WORD:vrf] [ipv4 unicast] [<summary|neighbors>:what]",
  "show [ip] bgp neighbors A.B.C.D:ip [<advertised-routes|routes|received-routes>:what]",
  "show [ip] bgp [ipv4 unicast] A.B.C.D:ip",
  "show [ip] bgp [ipv4 unicast] A.B.C.D/M:net",
  "show bgp ipv6 unicast [<summary|neighbors>:what]",
  "show bgp l2vpn evpn summary",
  "show bfd peers [<brief|counters>:what]",
  "show bfd peer A.B.C.D:ip [counters]",
]) {
  add("view", syntax, (a, ctx) => ({ output: showCommand.run(a.words!.split(" ").slice(1), ctx).output }));
}

cmds.push(...srv6Commands);
const TABLE = cmds.map((cmd) => ({ cmd, forms: variants(cmd.syntax) }));

// --- sessions -------------------------------------------------------------------------------------

const nodeOf = (stack: string[]): Node => {
  const top = stack[stack.length - 1];
  return top.startsWith("if:") ? "interface" : top.startsWith("isis:") ? "isis" : top === "config" ? "config" : (srv6NodeOf(top) ?? "view");
};

export function vtyshPrompt(stack: string[], hostname: string): string {
  return `${hostname}${{ view: "", config: "(config)", interface: "(config-if)", isis: "(config-router)", ...SRV6_PROMPTS }[nodeOf(stack)]}#`;
}

const shortens = (word: string, full: string, min: number) => word.length >= min && full.startsWith(word);

/** One line typed in vtysh. */
export function runVtysh(input: string, stack: string[], ctx: CommandContext): VtyshResult {
  const stay = (output: OutputLine[] = [], bad = false): VtyshResult => ({ output, stack, ...(bad ? { failed: true } : {}) });
  const words = input.trim().split(/\s+/);
  if (!words[0] || /^[!#]/.test(words[0])) return stay();
  const node = nodeOf(stack);
  if (words.length === 1 && (words[0] === "exit" || words[0] === "quit")) return stack.length <= 1 ? { output: [], stack: [], toBash: true } : { output: [], stack: stack.slice(0, -1) };
  if (words.length === 1 && words[0] === "end") return { output: [], stack: stack.slice(0, 1) };
  if (node !== "view" && words[0] === "do") {
    const r = runVtysh(words.slice(1).join(" "), stack.slice(0, 1), ctx);
    return { ...r, stack };
  }
  if (node === "view") {
    if (shortens(words[0], "configure", 4) && (words.length === 1 || (words.length === 2 && shortens(words[1], "terminal", 1)))) return { output: [], stack: [...stack, "config"] };
    if (shortens(words[0], "write", 2) && (words.length === 1 || (words.length === 2 && shortens(words[1], "memory", 1))))
      return stay([muted("(the simulator has no /etc/frr files: `config save -y` saves the FRR configuration together with CONFIG_DB)")]);
  }
  // vtysh_execute_func: the current node first, then its parent.
  const nodes: Node[] = node === "view" ? [node] : stack.slice(1).map((_, i) => nodeOf(stack.slice(0, stack.length - i)));
  let problem: Match;
  for (const [up, n] of nodes.entries()) {
    const m = match(n, words);
    if (m && typeof m === "object") {
      const base = stack.slice(0, stack.length - up);
      // "router isis" may have been deleted meanwhile in another session.
      if (n === "isis" && !isisConfig(ctx.device)?.instance) return stay([err("% The IS-IS instance no longer exists.")], true);
      const r = m.cmd.run(m.args, ctx, base[base.length - 1]);
      return { output: r.output ?? [], stack: r.enter ? [...base, r.enter] : base, ...(r.failed ? { failed: true } : {}) };
    }
    problem ??= m;
    if (m) break; // ambiguous or incomplete: FRR does not walk up
  }
  if (problem === "ambiguous") return stay([err(`% Ambiguous command: ${input.trim()}`)], true);
  if (problem === "incomplete") return stay([err(`% Command incomplete: ${input.trim()}`)], true);
  const note = node === "view" ? [] : [muted("(in the simulator vtysh configures IS-IS only, and SRv6; OSPF, BGP and other static routes: `config …` or sonic-cli)")];
  return stay([err(`% Unknown command: ${input.trim()}`), ...note], true);
}

export const vtyshCommand: CommandHandler = {
  name: "vtysh",
  cli: "sonic",
  summary: "FRR shell: show commands of the routing daemons, IS-IS and SRv6 configuration",
  usage: 'vtysh [-c "command"] [-c "command" ...]',
  help: [
    "VTYSH (FRR)",
    "",
    "Usage:",
    "  vtysh                      (an interactive session; `exit` leaves it)",
    '  vtysh -c "show isis neighbor"',
    '  vtysh -c "configure terminal" -c "router isis 1" -c "net 49.0001.0000.0000.0001.00"',
    '  vtysh -c "configure terminal" -c "interface Ethernet0" -c "ip router isis 1"',
    "",
    "Each -c is one line of the session; it stops at the first command that fails.",
    "IS-IS is configured here only, SRv6 also (segment-routing; ip route … sr0 segments …).",
    "Show: isis, segment-routing srv6 locator, ip route, ip ospf, bgp, bfd, ipv6 route, ipv6 ospf6, running-config.",
  ],
  run(args, ctx) {
    const { device } = ctx;
    if (!isSwitch(device.type) && !isRouter(device.type)) return { output: [err("vtysh: command not found")] };
    // /usr/bin/vtysh on SONiC is `docker exec bgp vtysh`.
    if (isSwitch(device.type) && !featureEnabled(device, "bgp")) return dockerCommand.run(["exec", "bgp", "vtysh"], ctx);
    if (!args.length) return { output: [line(""), line("Hello, this is FRRouting."), line("")], enter: ["vtysh"] };
    const lines: string[] = [];
    for (let i = 0; i < args.length; i += 2) {
      if (args[i] !== "-c") return { output: [err(`vtysh: only -c is available in the simulator (got "${args[i]}")`)] };
      if (args[i + 1] === undefined) return { output: [err("vtysh: option requires an argument -- 'c'")] };
      lines.push(...args[i + 1].split("\n"));
    }
    const output: OutputLine[] = [];
    let stack = ["vtysh"];
    for (const l of lines) {
      const r = runVtysh(l, stack, ctx);
      output.push(...r.output);
      stack = r.stack;
      if (r.failed || r.toBash) break;
    }
    return { output };
  },
};
