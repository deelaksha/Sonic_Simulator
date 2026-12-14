/**
 * Output filters after `|`, for both command lines.
 *
 * KLISH: include/pipe.xml allows up to five of `grep|except|find <pattern> [ignore-case]`,
 * `no-more` and `save <file> [append]` after a show command; the matching follows
 * sonic-mgmt-framework CLI/actioner/rpipe_utils.py (a regular expression, line by line).
 *
 * Linux / Click shell: grep, head, tail, wc -l, cat, less and more. The other programs of a
 * real shell are not there, and say so.
 */
import { OutputLine, err, line, muted } from "./types";

type Filtered = OutputLine[] | { error: string };

/**
 * The parts of a command line between its pipes. A `|` inside quotes or inside a word is not one:
 * CONFIG_DB keys are typed bare here (`sonic-db-cli CONFIG_DB exists UDLD|GLOBAL`).
 */
export function splitPipes(raw: string): string[] {
  const parts = [""];
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote ? c === quote : c === '"' || c === "'") quote = quote ? "" : c;
    if (c === "|" && !quote && /^\s|\s$/.test((raw[i - 1] ?? "") + (raw[i + 1] ?? ""))) parts.push("");
    else parts[parts.length - 1] += c;
  }
  return parts.map((p) => p.trim());
}

/** Errors go to stderr, and the simulator's own "not simulated" notes must not disappear: a pipe leaves both alone. */
const unpiped = (o: OutputLine) => o.kind === "error" || (o.kind === "muted" && /not (simulated|modelled)/.test(o.text));

/** One entry per printed row (a command may print several rows in one line object). */
const rowsOf = (out: OutputLine[]): OutputLine[] => out.flatMap((o) => o.text.split("\n").map((text) => ({ ...o, text })));

// --- KLISH ---

export const KLISH_PIPES: Record<string, string> = {
  except: "Show only text that does not match a pattern",
  find: "Search for the 1st occurrence of a pattern and display all the subsequent configs",
  grep: "Show only text that matches a pattern",
  "no-more": "Don't paginate output",
  save: "Save output to a file in user's home folder",
};
const MAX_KLISH_PIPES = 5;

/** A `|` that KLISH takes as a pipe is a word of its own. Returns the column of the first one, or -1. */
export const klishPipeAt = (raw: string): number => raw.search(/(?<=^(?:[^"]|"[^"]*")*\s)\|(?=\s|$)/);

/** Check the words after the first `|`: the column (in `text`) that does not fit, or undefined. */
export function checkKlishPipes(text: string): { column: number; incomplete?: boolean } | undefined {
  const words = [...text.matchAll(/"[^"]*"?|\S+/g)].map((m) => ({ w: m[0], at: m.index }));
  const end = { column: text.length, incomplete: true };
  let i = 0;
  for (let pipe = 0; ; pipe++) {
    const cmd = words[i++];
    if (!cmd) return end;
    const name = cmd.w.toLowerCase();
    if (!(name in KLISH_PIPES) || pipe >= MAX_KLISH_PIPES) return { column: cmd.at };
    if (name !== "no-more") {
      if (!words[i++]) return end;
      if (words[i]?.w === (name === "save" ? "append" : "ignore-case")) i++;
    }
    if (!words[i]) return undefined;
    if (words[i++].w !== "|") return { column: words[i - 1].at };
  }
}

/** Run the output of a show command through a checked filter text. */
export function filterKlish(out: OutputLine[], text: string): OutputLine[] {
  const kept = out.filter(unpiped);
  let rows = rowsOf(out.filter((o) => !unpiped(o)));
  for (const part of text.split(/\s\|\s+/)) {
    const [, name, rest] = part.trim().match(/^(\S+)\s*(.*)$/)!;
    if (name.toLowerCase() === "no-more") continue;
    if (name.toLowerCase() === "save") {
      rows = [muted("(simulator) not saved: the switches of the lab have no file system for command output")];
      continue;
    }
    const ignoreCase = / ignore-case$/.test(rest);
    const pattern = rest.replace(/ ignore-case$/, "").trim().replace(/^"|"$/g, "");
    let re: RegExp;
    try {
      re = new RegExp(pattern, ignoreCase ? "i" : "");
    } catch (e) {
      return [err(`%Error: ${(e as Error).message}`)];
    }
    const hit = (o: OutputLine) => re.test(o.text);
    if (name.toLowerCase() === "grep") rows = rows.filter(hit);
    else if (name.toLowerCase() === "except") rows = rows.filter((o) => !hit(o));
    else rows = rows.some(hit) ? rows.slice(rows.findIndex(hit)) : [];
  }
  return [...kept, ...rows];
}

// --- Linux shell ---

/** Words of a shell command without their quotes. */
const shellWords = (s: string): string[] => [...s.matchAll(/(?:"[^"]*"|'[^']*'|\S)+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));

/** A basic regular expression (plain grep) escapes the operators that an extended one writes bare. */
const basicToExtended = (p: string) => p.replace(/\\([|+?(){}])|([|+?(){}])/g, (_, escaped, bare) => escaped ?? `\\${bare}`);

function grep(args: string[], rows: OutputLine[]): Filtered {
  const flags = new Set<string>();
  const context = { A: 0, B: 0 };
  let pattern: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!/^-./.test(a)) {
      if (pattern !== undefined) return { error: `grep: ${a}: No such file or directory` };
      pattern = a;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const f = a[j];
      if ("ABCe".includes(f)) {
        const value = a.slice(j + 1) || args[++i];
        if (value === undefined) return { error: `grep: option requires an argument -- '${f}'` };
        if (f === "e") pattern = value;
        else if (!/^\d+$/.test(value)) return { error: `grep: ${value}: invalid context length argument` };
        else {
          if (f !== "B") context.A = Number(value);
          if (f !== "A") context.B = Number(value);
        }
        break;
      }
      if (!"ivcnwEF".includes(f)) return { error: `grep: invalid option -- '${f}'` };
      flags.add(f);
    }
  }
  if (pattern === undefined) return { error: "Usage: grep [OPTION]... PATTERNS [FILE]..." };
  let re: RegExp;
  try {
    const src = flags.has("F") ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : flags.has("E") ? pattern : basicToExtended(pattern);
    re = new RegExp(flags.has("w") ? `\\b(?:${src})\\b` : src, flags.has("i") ? "i" : "");
  } catch {
    return { error: "grep: Invalid regular expression" };
  }
  const hits = rows.map((o) => re.test(o.text) !== flags.has("v"));
  if (flags.has("c")) return [line(String(hits.filter(Boolean).length))];
  const out: OutputLine[] = [];
  let last = -1;
  rows.forEach((o, i) => {
    if (!hits.slice(Math.max(0, i - context.A), i + context.B + 1).some(Boolean)) return;
    if ((context.A || context.B) && last >= 0 && i > last + 1) out.push(line("--"));
    last = i;
    out.push(flags.has("n") ? { ...o, text: `${i + 1}${hits[i] ? ":" : "-"}${o.text}` } : o);
  });
  return out;
}

/** head / tail: `-n N`, `-nN` or `-N`; head -n -N (all but the last N) and tail -n +N (from row N). */
function headTail(cmd: "head" | "tail", args: string[], rows: OutputLine[]): Filtered {
  let n = "10";
  if (args.length) {
    const m = args.join(" ").match(/^(?:-n ?([-+]?\d+)|-(\d+))$/);
    if (!m) return { error: `${cmd}: cannot read '${args.join(" ")}': use ${cmd} [-n NUMBER]` };
    n = m[1] ?? m[2];
  }
  const count = Number(n.replace(/^[-+]/, ""));
  if (cmd === "head") return n.startsWith("-") ? rows.slice(0, Math.max(0, rows.length - count)) : rows.slice(0, count);
  return n.startsWith("+") ? rows.slice(Math.max(0, count - 1)) : count ? rows.slice(-count) : [];
}

/** Run `out` through `| filter | filter ...`. */
export function filterShell(out: OutputLine[], filters: string[]): OutputLine[] {
  const stderr = out.filter(unpiped);
  let rows = rowsOf(out.filter((o) => !unpiped(o)));
  for (const f of filters) {
    const [cmd, ...args] = shellWords(f);
    let r: Filtered;
    if (!cmd) r = { error: "bash: syntax error near unexpected token `|'" };
    else if (cmd === "grep" || cmd === "egrep") r = grep(cmd === "egrep" ? ["-E", ...args] : args, rows);
    else if (cmd === "head" || cmd === "tail") r = headTail(cmd, args, rows);
    else if (cmd === "wc" && args.join(" ") === "-l") r = [line(String(rows.length))];
    else if ((cmd === "cat" || cmd === "less" || cmd === "more") && !args.length) r = rows;
    else if (cmd === "wc") r = { error: "wc: only `wc -l` is available in this simulator" };
    else r = { error: `${cmd}: not available after a pipe in this simulator (grep, head, tail, wc -l, cat, less, more)` };
    if ("error" in r) return [...stderr, err(r.error)];
    rows = r;
  }
  return [...stderr, ...rows];
}
