import "../lib/commands/sonic-cli/features";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { cliModeFor } from "../lib/commands/sonic-cli";
import { setGrammar } from "../lib/sonic/grammar";

const S = () => useLabStore.getState();
setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
const text = (id: string) => (S().terminals[id] ?? []).map((l) => l.text).join("\n");

it("two terminals of one switch: tcpdump runs in one while the other configures, each with its own mode", () => {
  S().newLab();
  const [a, b, s] = [S().addDevice("pc"), S().addDevice("pc"), S().addDevice("switch", undefined, 4)];
  for (const [d, n, i] of [[a, 1, 0], [b, 2, 1]] as const) {
    S().setInterfaceIp(d, `${d}-if0`, `10.0.0.${n}`, 24);
    S().connect(d, `${d}-if0`, s, `${s}-if${i}`);
  }
  S().setDataplaneMode(s, "vs"); // the kernel forwards, so tcpdump sees the transit packets
  const two = `${s}~2`;
  S().execCommand(two, "sudo tcpdump -i Ethernet0 icmp");
  S().execCommand(s, "configure terminal");
  S().execCommand(s, "interface Vlan 10");
  expect(cliModeFor(S().network.devices[s], S().cliMode[s]).length).toBeGreaterThan(1);
  expect(S().cliMode[two]?.length ?? 1).toBe(1); // still at sonic#
  expect(S().network.devices[s].config.vlans!.some((v) => v.id === 10)).toBe(true); // one switch, two terminals
  expect(S().configChanges.at(-1)!.deviceId).toBe(s);

  S().execCommand(a, "ping -c 1 10.0.0.2");
  expect(text(two)).toMatch(/10\.0\.0\.1 > 10\.0\.0\.2: ICMP echo request/);
  expect(text(s)).not.toMatch(/echo request/);
  S().stopLiveCapture(two);
  expect(S().liveCaptures[two]).toBeUndefined();

  S().removeDevice(s);
  for (const all of [S().terminals, S().cliMode, S().terminalHistory, S().liveCaptures]) expect(Object.keys(all).filter((k) => k.startsWith(s))).toEqual([]);
});

it("vtysh is a mode of the terminal it was started in", () => {
  S().newLab();
  const s = S().addDevice("switch", undefined, 4);
  S().execCommand(s, "exit");
  S().execCommand(s, "vtysh");
  expect(S().cliMode[s]).toEqual(["vtysh"]);
  S().execCommand(s, "configure terminal");
  S().execCommand(s, "router isis 1");
  expect(S().execCommand(s, "net 49.0001.0000.0000.0001.00").output).toEqual([]);
  S().execCommand(s, "end");
  expect(S().execCommand(s, "show running-config").output.map((l) => l.text).join("\n")).toMatch(/router isis 1\n net 49\.0001/);
  S().execCommand(s, "exit");
  expect(S().cliMode[s]).toEqual([]);
});

it("a lab file with the PFC watchdog of an older version still has it", () => {
  S().newLab();
  const s = S().addDevice("switch", undefined, 4);
  const file = JSON.parse(S().exportLab());
  const d = Object.values(file.devices as Record<string, { config: { features?: Record<string, unknown> } }>)[0];
  (d.config.features ??= {}).pfc = { pfcwd: { started: true, action: "drop", detectionTime: 200, restorationTime: 400, ports: ["Ethernet1"] }, interfaces: { Ethernet1: { priorities: [3] } } };
  expect(S().importLab(JSON.stringify(file))).toBe(true);
  S().execCommand(s, "exit");
  const text = S().execCommand(s, "show pfcwd config").output.map((l) => l.text).join("\n");
  expect(text).toMatch(/Ethernet1\s+drop\s+200\s+400/);
  expect(text).not.toMatch(/Ethernet2|started/);
});
