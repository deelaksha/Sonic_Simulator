import { it } from "vitest";
import { readFileSync } from "fs";
import { setGrammar, checkLine, helpFor } from "../lib/sonic/grammar";
setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
it("g", () => {
  const D = process.env.S!;
  const K = JSON.parse(readFileSync(D + "/aud/klish.json", "utf8"));
  const base = JSON.parse(readFileSync(D + "/cli/base.json", "utf8"));
  const n: Record<string, number> = {}; const ex: Record<string, string[]> = {};
  for (const r of base) {
    const cmd = r.cmd.split(" | ")[0];
    const c = checkLine(r.v, cmd);
    const k = `neg=${r.neg} grammar=${c.ok ? "ok" : c.incomplete ? "incomplete" : "invalid"}`;
    n[k] = (n[k] ?? 0) + 1; (ex[k] ??= []).push(`[${r.v.slice(0, -5)}] ${cmd}   @${c.column}  => ${r.out.slice(0, 70).replace(/\n/g, "\\n")}`);
  }
  console.log(n);
  for (const [v, l] of [["configure-view", "interface "], ["configure-view", "interface range "], ["configure-view", "interface Ethernet "], ["configure-view", "interface PortChannel 10 "], ["enable-view", "show ip route "], ["enable-view", "show ip route | "], ["configure-if-view", "ip "], ["configure-view", "ip name-server "]]) console.log(l, helpFor(v, l).map((c) => c.token).join(" , ").slice(0, 400));
  for (const k of Object.keys(n)) if (!(k === "neg=false grammar=ok")) console.log("\n## " + k + "\n" + ex[k].slice(0, 400).join("\n"));
});
