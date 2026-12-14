/**
 * Loads the real Broadcom/Dell Enterprise SONiC KLISH grammar (captured from the
 * live device, compiled by scripts/compile-klish-grammar.ts) and drives the
 * modal CLI's command tree, `?` help and Tab-completion straight from it — so the
 * simulator's command surface matches the device instead of being hand-guessed.
 */
import { KLISH_PIPES } from "../commands/pipe";

export interface GParam {
  name: string;
  help: string;
  ptype?: string;
  optional?: boolean;
  mode?: string;
  view?: string;
  viewid?: string;
  value?: string; // the literal a subcommand matches, when it is not its name
  order?: boolean; // an optional parameter that must come in the listed order
  depth?: number; // nesting: a parameter belongs to the closest shallower one before it
}
export interface GCommand {
  name: string; // full space-separated keyword path, e.g. "show interface status"
  help: string;
  view?: string; // target mode this command switches to
  viewid?: string;
  params?: GParam[];
  freeArgs?: boolean; // takes any further words (ping, traceroute)
  stub?: boolean; // a bare keyword such as `spanning-tree`: typed alone, it does nothing
}

interface SlimGrammar {
  views: Record<string, GCommand[]>;
  viewMeta: Record<string, { prompt?: string; depth?: string }>;
  ptypes?: Record<string, { method?: string; pattern: string }>;
}

// The 1.5MB grammar is loaded at runtime (public/sonic-cli-grammar.json in the
// browser, fs in tests) rather than bundled — see setGrammar/loadGrammarBrowser.
let GRAMMAR: SlimGrammar = { views: {}, viewMeta: {} };

export function setGrammar(g: SlimGrammar): void {
  GRAMMAR = g;
}
export function isGrammarLoaded(): boolean {
  return Object.keys(GRAMMAR.views).length > 0;
}

/** Fetch + install the grammar in the browser (idempotent). */
let loadPromise: Promise<void> | null = null;
export function loadGrammarBrowser(): Promise<void> {
  if (isGrammarLoaded()) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = fetch("/sonic-cli-grammar.json")
      .then((r) => r.json())
      .then((g: SlimGrammar) => setGrammar(g))
      .catch(() => { loadPromise = null; });
  }
  return loadPromise;
}

export const VIEW_META = new Proxy({} as Record<string, { prompt?: string; depth?: string }>, {
  get: (_t, k: string) => GRAMMAR.viewMeta[k],
});

/** Map an internal mode-stack top ("exec"/"config"/"if-Ethernet0") to a grammar VIEW. */
export function viewForStackTop(top: string | undefined): string {
  if (!top || top === "exec") return "enable-view";
  if (top.startsWith("gv:")) return top.slice(3).split("|")[0]; // generic sub-view frame
  if (top === "config") return "configure-view";
  if (top.startsWith("if-Vlan")) return "configure-vlan-view";
  if (top.startsWith("if-Loopback")) return "configure-lo-view";
  if (top.startsWith("if-PortChannel") || top.startsWith("if-po") || top.startsWith("if-PO")) return "configure-lag-view";
  if (top.startsWith("if-Management")) return "configure-if-mgmt-view";
  if (top.startsWith("if-")) return "configure-if-view";
  if (top.startsWith("range:")) return top.slice(6).split("|")[0];
  if (top.startsWith("view:")) return top.slice(5); // explicit grammar view
  return "enable-view";
}

export function commandsForView(view: string): GCommand[] {
  return GRAMMAR.views[view] ?? [];
}

/** Build a sub-view stack frame for a feature handler's `enter` (with optional context). */
export function subViewFrame(targetView: string, ctx = ""): string {
  return `gv:${targetView}|${promptBodyFor(targetView, ctx)}|${ctx}`;
}

/** The prompt "(...)" body for a target view, e.g. "config-router-bgp"; a view of one named object shows its name. */
export function promptBodyFor(targetView: string, ctx = ""): string {
  const tmpl = VIEW_META[targetView]?.prompt;
  if (tmpl) {
    const inner = tmpl.match(/\(([^)]*)\)/)?.[1] ?? "";
    const body = inner.replace(/\$\{__config_mode\}/g, "config");
    const name = /^[\w.-]+$/.test(ctx) && body.split("${").length === 2 ? ctx : "";
    return body.replace(/\$\{[^}]+\}/g, name).replace(/-+$/, "");
  }
  return "config-" + targetView.replace(/^configure-/, "").replace(/-view$/, "");
}

/**
 * If the typed command in `view` is a mode-entry command (grammar has a target
 * `view`), return the sub-view to enter, its prompt body, and the trailing
 * context args. Data-driven from the real device grammar (COMMAND view=...).
 */
export function resolveModeEntry(view: string, tokens: string[]): { targetView: string; promptBody: string; ctx: string } | null {
  let best: GCommand | null = null;
  for (const c of commandsForView(view)) {
    if (!c.view) continue;
    const kw = c.name.split(/\s+/);
    if (kw.length <= tokens.length && kw.every((k, i) => k.toLowerCase() === tokens[i].toLowerCase())) {
      if (!best || kw.length > best.name.split(/\s+/).length) best = c;
    }
  }
  if (!best || !best.view) return null;
  const args = tokens.slice((best as GCommand).name.split(/\s+/).length);
  let targetView = (best as GCommand).view!;
  // "configure-${fbs-class-type}-classifier-view": the parameter's value names the view.
  if (targetView.includes("${")) targetView = args.map((t) => targetView.replace(/\$\{[^}]+\}/, t.toLowerCase())).find((v) => GRAMMAR.views[v]) ?? targetView;
  return { targetView, promptBody: promptBodyFor(targetView, args.join(" ")), ctx: args.join(" ") };
}

// --- parsing a line against a command's parameters, as klish does (clish/shell/shell_parse.c) ---

interface PNode extends GParam { kids: PNode[] }
const treeCache = new WeakMap<GCommand, PNode[]>();

function paramTree(c: GCommand): PNode[] {
  let roots = treeCache.get(c);
  if (!roots) {
    roots = [];
    const path: PNode[] = [];
    for (const p of c.params ?? []) {
      const node: PNode = { ...p, kids: [] };
      path.length = p.depth ?? 0;
      (path.length ? path[path.length - 1].kids : roots).push(node);
      path.push(node);
    }
    treeCache.set(c, roots);
  }
  return roots;
}

const regexCache = new Map<string, RegExp | null>();

/** Does a word satisfy a PTYPE? (regular expression, select list or integer range) */
function ptypeAccepts(ptype: string | undefined, word: string): boolean {
  const t = ptype ? GRAMMAR.ptypes?.[ptype] : undefined;
  if (!t) return true;
  if (t.method === "integer" || t.method === "unsignedInteger") {
    const [lo, hi] = t.pattern.split("..").map(Number);
    return /^-?\d+$/.test(word) && Number(word) >= lo && Number(word) <= hi;
  }
  if (t.method === "select") return t.pattern.split(/\s+/).some((o) => eqi(o.replace(/\(.*/, ""), word));
  if (!regexCache.has(t.pattern)) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(`^(?:${t.pattern})$`);
    } catch {
      /* a POSIX pattern JavaScript cannot compile: accept */
    }
    regexCache.set(t.pattern, re);
  }
  return regexCache.get(t.pattern)?.test(word) ?? true;
}

const isInterfaceType = (p: GParam) => !!p.ptype && GRAMMAR.ptypes?.[p.ptype]?.method === "regexp_select";
const isKeyword = (p: GParam) => p.mode === "subcommand" && !isInterfaceType(p);

/** Where parsing stopped: the parameters that may come at the end of the line, and how far it got. */
interface Parsed { ok: boolean; far: number; next: { param: GParam; number: boolean }[]; tried: { pos: number; param: GParam }[] }

function parseParams(c: GCommand, words: string[]): Parsed {
  const res: Parsed = { ok: !!c.freeArgs, far: 0, next: [], tried: [] };
  const reach = (pos: number) => { res.far = Math.max(res.far, pos); };

  const one = (p: PNode, pos: number, then: (pos: number) => void): void => {
    if (p.mode === "switch") return p.kids.forEach((k) => one(k, pos, then));
    reach(pos);
    if (pos === words.length) return void res.next.push({ param: p, number: false });
    const go = (next: number) => list(p.kids, 0, [], next, then);
    const w = words[pos];
    res.tried.push({ pos, param: p });
    if (isKeyword(p)) return eqi(w, p.value ?? p.name) ? go(pos + 1) : undefined;
    if (ptypeAccepts(p.ptype, w)) return go(pos + 1);
    // `Ethernet 0`: the interface type and its number may be two words
    if (!isInterfaceType(p) || !/^[a-z]+$/i.test(w) || !["0", "1", "1.1"].some((n) => ptypeAccepts(p.ptype, w + n))) return;
    reach(pos + 1);
    if (pos + 1 === words.length) res.next.push({ param: p, number: true });
    else if (ptypeAccepts(p.ptype, w + words[pos + 1])) go(pos + 2);
  };

  // Neighbouring optional parameters may come in any order, each at most once.
  const list = (ps: PNode[], i: number, used: PNode[], pos: number, then: (pos: number) => void): void => {
    if (i >= ps.length) return then(pos);
    if (!ps[i].optional) return one(ps[i], pos, (n) => list(ps, i + 1, [], n, then));
    let end = i;
    while (end < ps.length && ps[end].optional) end++;
    for (let j = i; j < end; j++) {
      const p = ps[j];
      if (!used.includes(p)) one(p, pos, (n) => list(ps, p.order ? j + 1 : i, [...used, p], n, then));
    }
    list(ps, end, [], pos, then);
  };

  list(paramTree(c), 0, [], 0, (pos) => {
    reach(pos);
    if (pos === words.length) res.ok = true;
  });
  return res;
}

const keywordCache = new WeakMap<GCommand, string[]>();
function keywordsOf(c: GCommand): string[] {
  let kw = keywordCache.get(c);
  if (!kw) keywordCache.set(c, (kw = c.name.split(/\s+/)));
  return kw;
}

/** The commands whose keyword path is the longest one that starts the line (a name can be defined twice). */
function commandsAt(view: string, words: string[]): { cmds: GCommand[]; kwLen: number } {
  let cmds: GCommand[] = [];
  let kwLen = 0;
  for (const c of commandsForView(view)) {
    const kw = keywordsOf(c);
    if (kw.length < kwLen || kw.length > words.length || !kw.every((k, i) => eqi(k, words[i]))) continue;
    if (kw.length > kwLen) cmds = [];
    kwLen = kw.length;
    cmds.push(c);
  }
  return { cmds, kwLen };
}

/** Split a line into words with their column; a quoted text is one word. */
function words(line: string): { text: string; at: number }[] {
  return [...line.matchAll(/"[^"]*"?|\S+/g)].map((m) => ({ text: m[0].replace(/^"|"$/g, ""), at: m.index }));
}

export interface LineCheck {
  ok: boolean;
  stub?: boolean; // a complete line that is only a keyword container
  incomplete?: boolean; // every word fits, more are needed
  column: number; // of the first word that does not fit
  range?: string; // that word is a number, and only a number between these limits fits
}

/** Check a whole line (keywords and parameters) against the device grammar of a view. */
export function checkLine(view: string, line: string): LineCheck {
  const w = words(line);
  const { cmds, kwLen } = commandsAt(view, w.map((x) => x.text));
  const args = w.slice(kwLen).map((x) => x.text);
  let far = 0;
  const parsed = cmds.map((c) => parseParams(c, args));
  for (const [i, p] of parsed.entries()) {
    if (p.ok) return { ok: true, stub: cmds[i].stub && !args.length, column: 0 };
    far = Math.max(far, p.far);
  }
  const bad = w[kwLen + far];
  const tried = parsed.flatMap((p) => p.tried.filter((t) => t.pos === far).map((t) => GRAMMAR.ptypes?.[t.param.ptype ?? ""]));
  const numeric = bad && /^-?\d+$/.test(bad.text) && tried.length > 0 && tried.every((t) => t?.method === "integer" || t?.method === "unsignedInteger");
  return { ok: false, incomplete: cmds.length > 0 && !bad, column: bad?.at ?? line.length, range: numeric ? tried[0]!.pattern : undefined };
}

/** True when the typed line is a real command of this view, parameters included. */
export function isKnownCommand(view: string, line: string): boolean {
  return checkLine(view, line).ok;
}

/**
 * The line with its abbreviated keywords written out (`sh run` → `show running-configuration`), as
 * klish completes a word that has one possible ending. Words it cannot complete stay as typed.
 */
export function expandLine(view: string, line: string): string {
  const done: string[] = [];
  for (const w of line.trim().match(/"[^"]*"?|\S+/g) ?? []) {
    const keywords = candidatesFor(view, done).filter((c) => !c.placeholder && startsCi(c.token, w));
    done.push(keywords.length === 1 && /^[a-z]/i.test(w) ? keywords[0].token : w);
  }
  return done.join(" ");
}

export interface Candidate {
  token: string; // literal keyword, or a "<ptype>" placeholder for an argument
  help: string;
  placeholder: boolean; // true when it represents an argument value, not a literal to complete
}

/**
 * Interface-selector ptypes complete to TYPE KEYWORDS, not a free value. On the
 * device these are KLISH "switch" alternatives (e.g. `interface ?` → Ethernet /
 * Vlan / Loopback / PortChannel / Management). Ptype names encode the allowed
 * types as abbreviations, e.g. PHY_INTERFACE, PHY_PO_INTERFACE (Ethernet +
 * PortChannel), PHY_VL_PO_LB_INTERFACE, VLAN_INTERFACE_RANGE, PHY_INTERFACE_SUBIF.
 * VLAN_ID / VLAN_RANGE are NOT selectors (plain numbers) — they lack "INTERFACE".
 */
const IF_ABBR: Record<string, string> = {
  PHY: "Ethernet", ETH: "Ethernet", ETHER: "Ethernet",
  VL: "Vlan", VLAN: "Vlan",
  PO: "PortChannel",
  LB: "Loopback", LOOPBACK: "Loopback",
  MGMT: "Management",
};

/** Type keywords a ptype offers (empty unless it is an interface selector). */
function interfaceKeywords(ptype: string | undefined): string[] {
  if (!ptype) return [];
  const p = ptype.toUpperCase();
  if (p === "FRONT_PANEL_PORT") return ["Ethernet"];
  if (!/INTERFACE|SUBIF/.test(p)) return [];
  const kws: string[] = [];
  for (const t of p.split("_")) {
    const k = IF_ABBR[t];
    if (k && !kws.includes(k)) kws.push(k);
  }
  return kws;
}

/** Case-insensitive equality / prefix (the CLI accepts either case). */
const eqi = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const startsCi = (tok: string, pfx: string): boolean => tok.toLowerCase().startsWith(pfx.toLowerCase());

/**
 * Given a mode view and the tokens already typed, return the set of possible
 * NEXT tokens (keywords + argument placeholders) with help — the basis for both
 * `?` help and Tab-completion.
 */
export function candidatesFor(view: string, typed: string[]): Candidate[] {
  const pipe = typed.indexOf("|");
  if (pipe > 0) return pipeCandidates(typed.slice(typed.lastIndexOf("|") + 1));
  const cmds = commandsForView(view);
  const out = new Map<string, Candidate>();
  const ownHelp = new Set<string>();
  for (const c of cmds) {
    const kw = keywordsOf(c);
    // Case 1: still inside the keyword path → suggest the next keyword.
    if (typed.length < kw.length) {
      if (kw.slice(0, typed.length).every((k, i) => eqi(k, typed[i]))) {
        const tok = kw[typed.length];
        // Help text: the command that IS this keyword ("show" → "Display running
        // system information"), not the first longer command through it ("show aaa").
        const own = kw.length === typed.length + 1;
        if (!out.has(tok) || (own && !ownHelp.has(tok))) {
          out.set(tok, { token: tok, help: c.help, placeholder: false });
          if (own) ownHelp.add(tok);
        }
      }
      continue;
    }
  }
  // The keyword path is complete → what its parameters allow next.
  const { cmds: at, kwLen } = commandsAt(view, typed);
  for (const c of at) {
    const { ok, next } = parseParams(c, typed.slice(kwLen));
    for (const { param: p, number } of next) {
      const kws = number || isKeyword(p) ? [] : interfaceKeywords(p.ptype);
      for (const k of kws) if (!out.has(k)) out.set(k, { token: k, help: p.help || k, placeholder: false });
      if (kws.length) continue;
      const literal = isKeyword(p);
      const tok = literal ? (p.value ?? p.name) : `<${(p.ptype ?? p.name).toLowerCase()}>`;
      const key = tok + (literal ? "" : `:${p.name}`);
      if (!out.has(key)) out.set(key, { token: tok, help: p.help || p.name, placeholder: !literal });
    }
    if (ok && !c.stub) {
      if (c.name.startsWith("show")) out.set("|", { token: "|", help: "Pipe through a command", placeholder: false });
      out.set("<cr>", { token: "<cr>", help: c.help, placeholder: true });
    }
  }
  return [...out.values()];
}

/** What may follow a `|` after a show command (include/pipe.xml). */
function pipeCandidates(typed: string[]): Candidate[] {
  const word = (token: string, help: string, placeholder = false): Candidate => ({ token, help, placeholder });
  const name = typed[0]?.toLowerCase();
  if (name === undefined) return Object.entries(KLISH_PIPES).map(([n, help]) => word(n, help));
  const end = [word("|", "Pipe through a command"), word("<cr>", "Run the command", true)];
  if (name === "no-more") return end;
  if (typed.length === 1) return [name === "save" ? word("<filename>", "File name", true) : word("<string>", "Regular expression", true)];
  if (typed.length === 2) return [name === "save" ? word("append", "Append to the file") : word("ignore-case", "Case insensitive"), ...end];
  return end;
}

/** Split a raw input line into (completed tokens, current partial token). */
export function splitTyped(line: string): { typed: string[]; partial: string } {
  const endsSpace = line.length > 0 && /\s$/.test(line);
  const toks = line.split(/\s+/).filter(Boolean);
  if (endsSpace || line === "") return { typed: toks, partial: "" };
  return { typed: toks.slice(0, -1), partial: toks[toks.length - 1] ?? "" };
}

/** `?` help: the candidates valid at the cursor, filtered by the current partial (case-insensitive). */
export function helpFor(view: string, line: string): Candidate[] {
  const { typed, partial } = splitTyped(line);
  return candidatesFor(view, typed).filter((c) => c.placeholder || startsCi(c.token, partial));
}

/**
 * Tab-completion (case-insensitive: `eth`/`ETH`/`Eth` all complete to `Ethernet`).
 * Only completes when unambiguous, or to the shared prefix of several matches —
 * it never auto-picks one of several similar commands.
 */
export function completeFor(view: string, line: string): { completed?: string; candidates: Candidate[] } {
  const { typed, partial } = splitTyped(line);
  const all = candidatesFor(view, typed);
  const literals = all.filter((c) => !c.placeholder && startsCi(c.token, partial));
  if (literals.length === 1) return { completed: literals[0].token, candidates: [] };
  // common-prefix (case-insensitive) completion when several share a longer prefix
  if (literals.length > 1) {
    const common = literals.map((l) => l.token).reduce((a, b) => {
      let i = 0;
      while (i < a.length && i < b.length && a[i].toLowerCase() === b[i].toLowerCase()) i++;
      return a.slice(0, i);
    });
    // Only extend if it grows the current token; otherwise list (do NOT pick one).
    if (common.length > partial.length) return { completed: common, candidates: literals };
    return { candidates: literals };
  }
  return { candidates: all.filter((c) => c.placeholder) };
}
