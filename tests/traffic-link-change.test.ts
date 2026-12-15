/** Continuous traffic keeps running while a link on its path goes down and up again. */
import "../lib/commands/sonic-cli/features";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setGrammar } from "../lib/sonic/grammar";
import { S, advance, byName } from "./control-helpers";

setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8")));
beforeEach(() => void vi.useFakeTimers());
afterEach(() => (S().stopTraffic(), vi.useRealTimers()));

it("counts the drops while the link is down, and delivers again after it comes up", () => {
  S().loadSample();
  const pc1 = byName("PC1").id;
  const pc2 = byName("PC2").id;
  expect(S().startTraffic({ srcDeviceId: pc1, dstIp: "192.168.100.101", protocol: "udp", srcPort: 1000, dstPort: 2000, size: 64, count: 0, intervalMs: 100, continuous: true } as never)).toBeNull();
  advance(2000); // with the daemons, as in the page
  const a = S().traffic!.sent;
  expect(a).toBeGreaterThan(10);
  S().execCommand(pc2, "ip link set eth0 down");
  // the switch loses the carrier too, and stops sending on that port
  expect(byName("SW1").interfaces.find((i) => i.connectedTo?.deviceId === pc2)!.operState).toBe("down");
  advance(2000); // with the daemons, as in the page
  const b = S().traffic!;
  expect(b.running).toBe(true);
  expect(b.sent + b.failed).toBeGreaterThan(a + 10);
  // SW1 forgets PC2's MAC with the port, floods, and has no other port: the panel lists that loss
  expect(Object.keys(b.drops).join("\n")).toMatch(/SW1: unknown unicast but no other ports in VLAN/);
  const rx = byName("PC2").interfaces[0].statistics.rxFrames;
  S().execCommand(pc2, "ip link set eth0 up");
  advance(2000); // with the daemons, as in the page
  expect(byName("PC2").interfaces[0].statistics.rxFrames).toBeGreaterThan(rx + 10);
});
