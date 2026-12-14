import { describe, it, expect } from "vitest";
import { createDevice, resetMacCounter } from "../lib/models/factory";
import { NetworkState } from "../lib/models/topology";
import { Simulation, SimEvent, CaptureRecord, resetIds } from "../lib/engine";
import { execute, CommandContext } from "../lib/commands";
import { Device } from "../lib/models/device";

function build() {
  resetMacCounter(1);
  resetIds();
  const sw1 = createDevice({ id: "sw1", type: "switch", name: "SW1", x: 0, y: 0, ports: 4 });
  const state: NetworkState = { devices: { sw1 }, connections: [] };
  return state;
}

function ctxFor(state: NetworkState, device: Device): CommandContext {
  const captures: CaptureRecord[] = [];
  return {
    device,
    network: state,
    captures,
    runSim<T>(fn: (sim: Simulation) => T): { value: T; events: SimEvent[] } {
      const sim = new Simulation(state);
      const value = fn(sim);
      captures.push(...sim.captures);
      return { value, events: sim.events };
    },
  };
}

const textOf = (r: { output: { text: string; kind?: string }[] }) => r.output.map((o) => o.text).join("\n");

describe("SONiC PFC / PFCWD feature (qos_pfc_pfcwd.txt)", () => {
  const on = (state: NetworkState, ...ports: string[]) => ports.forEach((p) => execute(`config pfc priority ${p} 3 on`, ctxFor(state, state.devices.sw1)));
  const run = (state: NetworkState, cmd: string) => textOf(execute(cmd, ctxFor(state, state.devices.sw1)));

  it("show pfcwd config without configuration is the empty table (pfcwd/main.py)", () => {
    expect(run(build(), "show pfcwd config").split("\n")).toHaveLength(2);
  });

  it("start needs PFC on the port, defaults restoration to 2 x detection and the action to drop", () => {
    const state = build();
    on(state, "Ethernet0");
    const text = run(state, "config pfcwd start all 250");
    expect(text).toContain("restoration time not defined; default to 2 times detection time: 500 ms");
    expect(text).toContain("SKIPPED: PFC is not enabled on port: Ethernet1");
    expect(text).not.toContain("port: Ethernet0");
    expect(run(state, "pfcwd show config")).toMatch(/Ethernet0\s+drop\s+250\s+500$/);
  });

  it("start with options, stop of one port, the polling interval and its limit", () => {
    const state = build();
    on(state, "Ethernet0", "Ethernet1");
    expect(run(state, "config pfcwd start --action forward --restoration-time 400 Ethernet0 Ethernet1 200")).toBe("");
    expect(run(state, "config pfcwd interval 300")).toContain("unable to use polling interval = 300ms, value is bigger than one of the configured detection time values");
    expect(run(state, "config pfcwd interval 200")).toBe("");
    expect(run(state, "show pfcwd config")).toMatch(/^Changed polling interval to 200ms\n.*\n.*\nEthernet0\s+forward\s+200\s+400\n/m);
    run(state, "config pfcwd stop Ethernet0");
    expect(run(state, "show pfcwd config")).not.toContain("Ethernet0");
    expect(run(state, "show pfcwd config")).toContain("Ethernet1");
    run(state, "config pfcwd stop");
    expect(run(state, "show pfcwd config")).not.toContain("Ethernet1");
  });

  it("rejects wrong times, actions and ports", () => {
    const state = build();
    on(state, "Ethernet0");
    for (const bad of ["abc", "99", "5001", "-r 50 200", "-a block 200", ""]) expect(run(state, `config pfcwd start ${bad}`)).toContain("Error: ");
    expect(run(state, "config pfcwd start Ethernet99 200")).toBe("Failed to run command, invalid options:\nEthernet99");
    expect(run(state, "show pfcwd config")).not.toContain("Ethernet0");
  });

  it("config pfc asymmetric on -> stored + platform warning (TC-19), show tags NOT APPLIED (TC-22)", () => {
    const state = build();
    const sw = state.devices.sw1;
    const cfg = execute("config pfc asymmetric Ethernet0 on", ctxFor(state, sw));
    expect(cfg.output.some((o) => o.kind === "error" && /not supported by this platform\/SAI/.test(o.text))).toBe(true);
    const show = textOf(execute("show pfc asymmetric Ethernet0", ctxFor(state, sw)));
    expect(show).toContain("Ethernet0");
    expect(show).toContain("on  (NOT APPLIED -- unsupported by platform)");
  });

  it("config pfc asymmetric off -> show reflects off", () => {
    const state = build();
    const sw = state.devices.sw1;
    execute("config pfc asymmetric Ethernet0 on", ctxFor(state, sw));
    execute("config pfc asymmetric Ethernet0 off", ctxFor(state, sw));
    const show = textOf(execute("show pfc asymmetric Ethernet0", ctxFor(state, sw)));
    expect(show).toContain("off");
    expect(show).not.toContain("NOT APPLIED");
  });

  it("config pfc asymmetric rejects an unknown interface", () => {
    const state = build();
    const sw = state.devices.sw1;
    expect(execute("config pfc asymmetric Ethernet99 on", ctxFor(state, sw)).output.some((o) => o.kind === "error")).toBe(true);
  });

  it("config pfc priority adds/removes priorities; rejects out-of-range (TC-67)", () => {
    const state = build();
    const sw = state.devices.sw1;
    execute("config pfc priority Ethernet0 3 on", ctxFor(state, sw));
    execute("config pfc priority Ethernet0 4 on", ctxFor(state, sw));
    expect(textOf(execute("show pfc priority Ethernet0", ctxFor(state, sw)))).toContain("3,4");
    execute("config pfc priority Ethernet0 3 off", ctxFor(state, sw));
    expect(textOf(execute("show pfc priority Ethernet0", ctxFor(state, sw)))).toContain("4");
    expect(execute("config pfc priority Ethernet0 8 on", ctxFor(state, sw)).output.some((o) => o.kind === "error")).toBe(true);
  });

  it("show pfcwd stats lists queues with counts; -e lists all", () => {
    const state = build();
    expect(run(state, "show pfcwd stats").split("\n")).toHaveLength(2);
    expect(run(state, "show pfcwd stats -e Ethernet0:3")).toMatch(/Ethernet0:3\s+N\/A\s+0\/0/);
  });
});
