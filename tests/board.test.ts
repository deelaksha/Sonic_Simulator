import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import "../lib/commands/sonic-cli/features";
import { useLabStore } from "../lib/store/lab-store";
import { setGrammar } from "../lib/sonic/grammar";
import { boardPart } from "../lib/switch3d/board";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
const S = () => useLabStore.getState();

it("the parts of the board show what the device holds", () => {
  S().loadSample();
  const sw = Object.values(S().network.devices).find((d) => d.type === "switch")!.id;
  const pc = Object.values(S().network.devices).find((d) => d.type === "pc")!.id;
  const part = (id: Parameters<typeof boardPart>[1], d = sw) => boardPart(S().network.devices[d], id);
  const fact = (p: ReturnType<typeof part>, k: string) => p.facts.find(([x]) => x === k)?.[1];
  expect(fact(part("ssd"), "Saved")).toMatch(/not yet/);
  expect(fact(part("fwd"), "L2 MAC")).toBeUndefined();

  S().execCommand(pc, "ping -c 1 192.168.100.101");
  expect(fact(part("fwd"), "L2 MAC")).toBe("2 entries");
  expect(part("mac").table!.rows[0].cells[2]).toBe(S().network.devices[sw].interfaces.find((i) => i.name === "Ethernet0")!.statistics.rxFrames);

  S().execCommand(sw, "write memory");
  expect(fact(part("ssd"), "In use now")).toMatch(/^the same/);
  for (const c of ["configure terminal", "interface Vlan 30", "end"]) S().execCommand(sw, c);
  expect(fact(part("ssd"), "In use now")).toMatch(/^differs/);
});
