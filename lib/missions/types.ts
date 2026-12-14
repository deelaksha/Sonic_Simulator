/**
 * Lab missions and troubleshooting labs.
 *
 * A Mission runs on top of a registered feature lab (lib/labs): the learner
 * loads the lab, then works through objectives that are checked live against
 * the simulated network every second (lib/missions/check.ts).
 *
 *   kind "mission"      guided exercise; each objective latches once it is met.
 *   kind "troubleshoot" the lab is broken right after it loads (`inject`); the
 *                       ticket describes only the symptom. Solved when every
 *                       objective holds at the same time (no latching).
 *
 * A troubleshooting mission also says what is expected, which commands show the
 * fault (`diagnostics`) and what the packet trace shows (`traceHint`). Its
 * `rootCause`, `explanation` and `solution` may be shown only after it is solved
 * or when the learner asks for them.
 *
 * Every mission carries its reference `solution` (shown on request in the UI,
 * and applied by tests to prove the objectives are reachable) and an
 * `explanation` shown once it is solved.
 */
import { LabApi } from "../labs/registry";
import { CheckCtx } from "./check";

export type MissionKind = "mission" | "troubleshoot";
export type MissionLevel = "beginner" | "intermediate" | "advanced";

export interface Objective {
  id: string;
  title: string;
  /** Progressive hints, revealed one at a time. */
  hints?: string[];
  check(c: CheckCtx): boolean;
}

/** One device's part of the reference solution. */
export interface SolutionStep {
  device: string;
  /** KLISH lines, applied from a fresh exec stack (`configure terminal` … `end`). */
  klish?: string[];
  /** Linux / Click commands typed at the device's shell. */
  shell?: string[];
  /** Wall-clock wait after this step so protocols can converge (ms). */
  waitMs?: number;
}

/** A command that shows the fault. */
export interface Diagnostic {
  device: string;
  /** KLISH exec command, or … */
  klish?: string;
  /** … a Linux / Click command. */
  shell?: string;
  /** What to look at in the output. It may point at the fault, but it does not give the fix. */
  look: string;
  /**
   * Tests: the output matches this while the fault is there, and no longer after the fix.
   * Unset: the command only gives something to compare with.
   */
  shows?: RegExp;
}

export interface Mission {
  id: string;
  labId: string;
  kind: MissionKind;
  level: MissionLevel;
  title: string;
  /** Mission: what to do. Troubleshoot: the ticket — symptom only, never the cause. */
  summary: string;
  objectives: Objective[];
  /** Troubleshoot only: break the freshly loaded lab. */
  inject?(api: LabApi): void;
  /** Troubleshoot: the devices on the path, with ports and addresses. */
  topology?: string;
  /** Troubleshoot: what works when nothing is broken. */
  expected?: string;
  /** Troubleshoot: commands that show the fault, in a useful order. */
  diagnostics?: Diagnostic[];
  /** Troubleshoot: what to look for in the packet trace (activity list, packet inspector, tcpdump). */
  traceHint?: string;
  /** Troubleshoot: the wrong configuration, in one or two sentences. Spoiler. */
  rootCause?: string;
  /** Spoiler. */
  solution: SolutionStep[];
  /** Shown once solved: why it broke the network and why the fix works. Comes after `rootCause`. */
  explanation: string;
}
