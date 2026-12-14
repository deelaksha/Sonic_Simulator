/** The timers copy the network with clonePlain: it must hold plain data only, in every lab, while protocols run. */
import "../lib/commands/sonic-cli/features";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clonePlain } from "../lib/models/clone";
import { setGrammar } from "../lib/sonic/grammar";
import { S, advance } from "./control-helpers";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
const LABS = [...new Set([...execSync("grep -rhoE 'registerLab\\(\"[a-z0-9-]+\"' lib/labs", { encoding: "utf8" }).matchAll(/"(.+)"/g)].map((m) => m[1]))];

/** Paths of values that are no plain data, or that are in the tree twice. */
function odd(v: unknown, path: string, seen: Map<object, string>, out: string[]): string[] {
  if (v === null || typeof v !== "object") return out;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) out.push(`${path} is a ${proto.constructor.name}`);
  if (seen.has(v)) out.push(`${path} is the same object as ${seen.get(v)}`);
  seen.set(v, path);
  for (const [k, x] of Object.entries(v)) odd(x, `${path}.${k}`, seen, out);
  return out;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it.each(LABS)("%s", (lab) => {
  S().loadFeatureLab(lab as never);
  advance(15_000);
  const net = S().network;
  expect(Object.keys(net.devices).length).toBeGreaterThan(0);
  expect(odd(net, "network", new Map(), []).slice(0, 10)).toEqual([]);
  expect(clonePlain(net)).toEqual(structuredClone(net));
}, 120_000);
