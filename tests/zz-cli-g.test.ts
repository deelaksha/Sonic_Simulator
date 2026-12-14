import { it } from "vitest";
import { readFileSync } from "fs";
import { setGrammar, checkLine } from "../lib/sonic/grammar";
setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
it("g", () => {
  const base = JSON.parse(readFileSync(process.env.S! + "/cli/r3.json", "utf8"));
  const seen = new Set<string>();
  for (const r of base) {
    const cmd = r.cmd.split(" | ")[0];
    if (/Invalid|rror|not completed|Usage|out of range|not simulated/.test(r.out)) continue;
    const c = checkLine(r.v, cmd);
    if (c.ok) { if (/eui-64|set metric|set community|ntp vrf|ntp server|match tcp|protocol 0/.test(cmd)) console.log("OK " + cmd); continue; }
    const k = r.v + cmd.replace(/\d+/g, "N");
    if (seen.has(k)) continue;
    seen.add(k);
    console.log(`${r.neg ? "NEG" : "pos"} [${r.v.slice(0, -5)}] ${cmd} @${c.column} => ${r.out.slice(0, 60).replace(/\n/g, "/")}`);
  }
});
