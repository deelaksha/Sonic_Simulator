/** Scenario 15: two tabs on one session (two copies of the app, a real BroadcastChannel). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TabSync as TabSyncType } from "../lib/store/tab-sync";

vi.setConfig({ testTimeout: 60_000 }); // each "tab" loads its own copy of the app
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function openTab(id: string) {
  vi.resetModules();
  await import("../lib/commands/sonic-cli/features");
  const { useLabStore } = await import("../lib/store/lab-store");
  const { TabSync } = await import("../lib/store/tab-sync");
  const join = (): TabSyncType => {
    useLabStore.setState({ currentSessionId: id });
    return new TabSync(id);
  };
  return { S: () => useLabStore.getState(), join };
}

let syncs: TabSyncType[] = [];
beforeEach(() => void (syncs = []));
afterEach(() => syncs.forEach((s) => s.close()));

it("tcpdump in one tab shows traffic generated in the other; devices and terminals are shared", async () => {
  const id = `session_test_${Date.now()}`;
  const A = await openTab(id);
  const pc = [1, 2].map((n) => {
    const d = A.S().addDevice("pc");
    A.S().setInterfaceIp(d, `${d}-if0`, `10.0.0.${n}`, 24);
    return d;
  });
  A.S().connect(pc[0], `${pc[0]}-if0`, pc[1], `${pc[1]}-if0`);
  syncs.push(A.join());
  const B = await openTab(id);
  syncs.push(B.join());
  await settle();
  expect(Object.keys(B.S().network.devices)).toEqual(pc); // the second tab gets the lab from the first

  B.S().execCommand(pc[1], "tcpdump -i eth0 udp");
  await settle();
  expect(A.S().liveCaptures[pc[1]]).toBeDefined();
  expect(A.S().startTraffic({ srcDeviceId: pc[0], dstIp: "10.0.0.2", protocol: "udp", srcPort: 1000, dstPort: 2000, size: 64, count: 5, intervalMs: 1, continuous: false })).toBeNull();
  await settle(500);
  const lines = () => B.S().terminals[pc[1]].filter((l) => /10\.0\.0\.1\.1000 > 10\.0\.0\.2\.2000/.test(l.text));
  expect(lines()).toHaveLength(5);
  expect(B.S().traffic).toMatchObject({ sent: 5, running: false });
  // The captured packets themselves are there too (packet capture panel, hardware view), each once.
  expect(B.S().captures.filter((c) => c.frame.udp?.dstPort === 2000)).toHaveLength(10);
  expect(B.S().captures).toHaveLength(A.S().captures.length);

  B.S().removeDevice(pc[0]);
  await settle();
  expect(Object.keys(A.S().network.devices)).toEqual([pc[1]]);
  A.S().undo(); // a change made in the other tab can be undone here
  await settle();
  expect(Object.keys(B.S().network.devices)).toEqual(pc);
});

it("changes made at the same moment in both tabs end in the same state", async () => {
  const id = `session_race_${Date.now()}`;
  const A = await openTab(id);
  A.S().addDevice("pc");
  syncs.push(A.join());
  const B = await openTab(id);
  syncs.push(B.join());
  await settle();
  A.S().addDevice("switch");
  B.S().addDevice("router");
  await settle(200);
  expect(A.S().network).toEqual(B.S().network);
});

it("pausing, stepping and the speed of the packet animation are the same in both tabs", async () => {
  const id = `session_play_${Date.now()}`;
  const A = await openTab(id);
  A.S().loadSample();
  syncs.push(A.join());
  const B = await openTab(id);
  syncs.push(B.join());
  await settle();
  A.S().startPacketAnim();
  A.S().showPacketHop(2);
  A.S().setPacketSpeed(0.5);
  await settle();
  expect(B.S().packetAnim).toMatchObject({ index: 2, paused: true, speed: 0.5 });
  B.S().setPacketPaused(false);
  await settle();
  expect(A.S().packetAnim.paused).toBe(false);
  // Both clocks start the same command at the same moment: no tab starts the other one again.
  A.S().startPacketAnim();
  B.S().startPacketAnim();
  const runs = [A.S().packetAnim.run, B.S().packetAnim.run];
  await settle();
  expect([A.S().packetAnim.run, B.S().packetAnim.run]).toEqual(runs);
});

it("a different session hears nothing", async () => {
  const A = await openTab("session_one");
  syncs.push(A.join());
  const B = await openTab("session_two");
  syncs.push(B.join());
  A.S().addDevice("pc");
  await settle();
  expect(B.S().network.devices).toEqual({});
});
