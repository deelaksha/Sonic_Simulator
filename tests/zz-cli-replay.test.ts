// temporary probe, deleted after use
import { it } from "vitest";
import { readFileSync, writeFileSync } from "fs";
import { setGrammar } from "../lib/sonic/grammar";
import { S, byName, out } from "./control-helpers";
import { cliPrompt } from "../lib/commands/sonic-cli";
setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
it("replay", () => {
  const D = process.env.S!;
  const K = JSON.parse(readFileSync(D + "/aud/klish.json", "utf8"));
  S().loadFeatureLab("lan");
  const id = byName("SW1").id;
  const res: unknown[] = [];
  const x = (c: string) => out(S().execCommand(id, c) as never);
  for (const [v, items] of Object.entries(K.views) as [string, { cmd: string; neg: boolean }[]][]) {
    const pre = v === "enable-view" ? [] : ["configure terminal", ...K.entry[v]];
    for (const it of items) {
      let entry = "";
      for (const p of pre) entry = x(p);
      const st = S().cliMode[id] ?? ["exec"];
      const prompt = cliPrompt(st, "sw1");
      const o = x(it.cmd);
      res.push({ cmd: it.cmd, neg: it.neg, v, prompt, out: o, entry });
      if (S().cliMode[id]?.length === 0) x("sonic-cli");
      x("end");
    }
  }
  writeFileSync(D + "/cli/" + (process.env.OUT ?? "replay") + ".json", JSON.stringify(res));
}, 900_000);
