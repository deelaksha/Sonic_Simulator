/**
 * Every troubleshooting mission, played like a learner: broken at the start, its
 * diagnostic commands run at the real prompts and show the fault, its solution
 * solves it, and then the same commands no longer show the fault.
 */
import "../lib/commands/sonic-cli/features";
import "../lib/labs";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "fs";
import { allMissions, getMission, Diagnostic, Mission } from "../lib/missions";
import { cliModeFor } from "../lib/commands/sonic-cli";
import { setGrammar } from "../lib/sonic/grammar";
import { resetAll } from "./helpers";
import { S, byName, out } from "./control-helpers";
import { settle, solve, metIds, typeAt } from "./mission-helpers";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 19, 9, 0, 0));
  resetAll();
});
afterEach(() => vi.useRealTimers());

const TROUBLE = allMissions().filter((m) => m.kind === "troubleshoot");
const ERROR = /% ?(Error|Invalid|Incomplete|Unknown)|command not found|No such command|Usage:|syntax error|don.t have permission/i;

const start = (id: string) => {
  S().startMission(id);
  settle(45_000);
};
const open = (m: Mission) => m.objectives.filter((o) => !metIds().includes(o.id)).map((o) => o.id);

/** Type it at the device's prompt, in the CLI it belongs to, and go back to the CLI that was open. */
function ask(d: Diagnostic): string {
  const dev = byName(d.device);
  const inKlish = () => cliModeFor(dev, S().cliMode[dev.id]).length > 0;
  const toggle = () => S().execCommand(dev.id, inKlish() ? "exit" : "sonic-cli");
  const change = inKlish() !== !!d.klish;
  if (change) toggle();
  const text = out(S().execCommand(dev.id, (d.klish ?? d.shell)!));
  if (change) toggle();
  return text;
}

describe("troubleshooting missions", () => {
  for (const m of TROUBLE) {
    it(m.id, () => {
      for (const k of ["topology", "expected", "traceHint", "rootCause", "explanation", "summary"] as const) expect(m[k]?.trim(), `${m.id}: ${k}`).toBeTruthy();
      expect(m.diagnostics?.length, `${m.id}: diagnostics`).toBeGreaterThan(0);
      expect(m.diagnostics!.some((d) => d.shows), `${m.id}: a diagnostic that shows the fault`).toBe(true);
      for (const d of m.diagnostics!) expect(d.look && (d.klish ?? d.shell), `${m.id}: diagnostic`).toBeTruthy();

      start(m.id);
      expect(S().mission?.solvedAtMs, "solved before any learner action").toBeUndefined();
      for (const d of m.diagnostics!) {
        const text = ask(d);
        const at = `${d.device}: ${d.klish ?? d.shell}\n${text}`;
        expect(text, at).not.toMatch(ERROR);
        if (d.shows) expect(text, `does not show the fault - ${at}`).toMatch(d.shows);
      }
      settle(5000); // test streams end
      expect(S().mission?.solvedAtMs, "solved by looking").toBeUndefined();

      solve(m.id);
      expect(open(m), "objectives open after the solution").toEqual([]);
      expect(S().mission?.solvedAtMs).toBeTypeOf("number");
      for (const d of m.diagnostics!.filter((x) => x.shows)) {
        const text = ask(d);
        expect(text, `still shows the fault after the fix - ${d.device}: ${d.klish ?? d.shell}`).not.toMatch(d.shows!);
      }
    });
  }

  // Another correct fix than the reference solution must count too.
  const OTHER_FIX: [string, string, [string, string][], string[]][] = [
    ["acl-trouble-order", "remove the deny rule", [], ["S1", "configure terminal", "ip access-list H1-POLICY", "no seq 10", "end"]],
    ["lan-trouble-route", "a default route", [], ["SW1", "configure terminal", "ip route 0.0.0.0/0 10.0.0.2", "end"]],
    ["lan-trouble-sflow-collector", "add a second collector", [["H1", "iperf3 -c 10.0.50.10 -u -b 10M -t 5"]], ["SW1", "configure terminal", "sflow collector 10.0.50.10 6343", "end"]],
    ["lan-trouble-ntp", "add a second server", [], ["SW1", "configure terminal", "ntp server 10.0.60.10", "end"]],
  ];
  for (const [id, how, then, [device, ...script]] of OTHER_FIX) {
    it(`${id} is also solved by: ${how}`, () => {
      start(id);
      S().runCliScript(byName(device).id, script);
      for (const [dev, cmd] of then) typeAt(dev, cmd);
      settle(15_000);
      expect(open(getMission(id)!)).toEqual([]);
    });
  }

  it("a wrong fix does not count: cutting the ring stops the storm, but the ring must stay", () => {
    start("stp-trouble-loop");
    S().runCliScript(byName("SW3").id, ["configure terminal", "interface Ethernet 1", "shutdown", "end"]);
    settle(5000);
    expect(open(getMission("stp-trouble-loop")!)).toEqual(["ring"]);
  });
});
