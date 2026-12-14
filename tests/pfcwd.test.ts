/** PFC pause frames from a host, the lossless queue they stop, and the PFC watchdog. */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resetAll } from "./helpers";
import { setGrammar } from "../lib/sonic/grammar";
import { projectConfigDb } from "../lib/sonicdb/config-db";
import { projectApplDb } from "../lib/sonicdb/appl-state-db";
import { projectCountersDb } from "../lib/sonicdb/asic-db";
import { buildPfc, parsePfc, pausedFraction } from "../lib/protocols/pfc";
import { QueueCounters, PfcCounters } from "../lib/protocols/qos-model";
import { S, advance, byName, out } from "./control-helpers";

beforeAll(() => setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8"))));
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(30_000_000);
  resetAll();
  S().loadFeatureLab("qos"); // S1 is at its Linux shell; DSCP 26 -> queue 3
  advance(3000);
  sw("config pfc priority Ethernet2 3 on");
  sw("config qos map dscp-tc add LAB-DSCP 0 3"); // ping uses queue 3 too
  run("H3", "iperf3 -s");
});
afterEach(() => vi.useRealTimers());

const run = (dev: string, cmd: string) => out(S().execCommand(byName(dev).id, cmd));
const sw = (cmd: string) => run("S1", cmd);
const traffic = (secs = 60) => run("H1", `iperf3 -c 192.168.3.10 -u -b 400M -S 104 -t ${secs}`);
const storm = (frames = 600_000, bitmap = 8) => run("H3", `pfc_gen.py -i eth0 -p ${bitmap} -t 65535 -n ${frames}`);
const q3 = () => (byName("S1").config.features!["qos-queues"] as QueueCounters).Ethernet2[3];
const rx = () => (byName("S1").config.features!["qos-pfc"] as PfcCounters).Ethernet2.rx;
const log = () => sw("show logging");
const ping = () => run("H1", "ping -c 1 192.168.3.10");
const counters = () => {
  const c = projectCountersDb(byName("S1"));
  return c.COUNTERS[String(c.COUNTERS_QUEUE_NAME_MAP[""]["Ethernet2:3"])];
};

describe("PFC pause frames", () => {
  it("have the 802.1Qbb layout and parse back", () => {
    const b = buildPfc(0x18, 65535);
    expect(b).toHaveLength(46);
    expect(b.slice(0, 14)).toEqual([0x01, 0x01, 0x00, 0x18, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]);
    expect(parsePfc(b)).toEqual([undefined, undefined, undefined, 65535, 65535, undefined, undefined, undefined]);
    expect(parsePfc([0, 1, 0xff, 0xff, ...b.slice(4)])).toBeUndefined();
  });

  it("stop the lossless queue of their priority: the sender is paused, nothing is dropped", () => {
    traffic();
    advance(2000);
    const sent = q3().pkts;
    expect(sent).toBeGreaterThan(0);
    storm();
    advance(500);
    const at = q3().pkts;
    advance(3000);
    expect(q3().pkts).toBe(at);
    expect(q3().occ).toBeGreaterThan(0);
    expect(q3().dropPkts).toBe(0);
    expect(rx()[3]).toBeGreaterThan(10_000);
    expect((byName("S1").config.features!["qos-pfc"] as PfcCounters).Ethernet0.tx[3]).toBeGreaterThan(0);
    run("H3", "pfc_gen.py --stop");
    advance(1000);
    expect(q3().pkts).toBeGreaterThan(at);
  });

  it("do nothing to a priority without PFC, and one frame pauses for its time only", () => {
    traffic();
    storm(600_000, 2);
    advance(2000);
    const at = q3().pkts;
    advance(1000);
    expect(q3().pkts).toBeGreaterThan(at);
    expect(rx()[1]).toBeGreaterThan(0);
    expect(pausedFraction(byName("S1"), "Ethernet2", 1)).toBe(0);
    run("H3", "pfc_gen.py --stop");
    storm(1);
    advance(100);
    const f = pausedFraction(byName("S1"), "Ethernet2", 3);
    expect(f).toBeGreaterThan(0);
    expect(f).toBeLessThan(1);
    advance(300);
    expect(pausedFraction(byName("S1"), "Ethernet2", 3)).toBe(0);
  });

  it("are refused with a wrong port, time or bitmap; a captured frame shows its content", () => {
    expect(run("H3", "pfc_gen.py -i eth9 -p 8 -t 1")).toContain("No such device");
    expect(run("H3", "pfc_gen.py -i eth0 -p 300 -t 1")).toContain("Enable class bitmap is not valid");
    expect(run("H3", "pfc_gen.py -i eth0 -p 8 -t 70000")).toContain("Quanta is not valid");
    run("H3", "tcpdump -i eth0 -c 1");
    storm(10);
    advance(500);
    expect((S().terminals[byName("H3").id] ?? []).map((l) => l.text).join("\n")).toContain("PFC pause, priority 3 time 65535");
  });
});

describe("PFC watchdog", () => {
  it("drop: finds the storm after the detection time, drops, restores after the restoration time", () => {
    sw("config pfcwd start --action drop Ethernet2 400 --restoration-time 1000");
    traffic();
    advance(2000);
    expect(log()).toContain("Started PFC Watchdog on port Ethernet2");
    expect(counters().PFC_WD_STATUS).toBe("operational");
    storm();
    advance(300);
    expect(counters().PFC_WD_STATUS).toBe("operational");
    advance(700);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
    expect(log()).toMatch(/PFC Watchdog detected PFC storm on port Ethernet2, queue index 3, queue id 0x15[0-9a-f]+ and port id 0x1[0-9a-f]+/);
    expect(projectApplDb(byName("S1")).PFC_WD_TABLE_INSTORM.Ethernet2).toEqual({ "3": "storm" });
    const tx = q3().pkts;
    advance(3000);
    expect(q3().pkts).toBe(tx);
    expect(q3().dropPkts).toBeGreaterThan(1000);
    expect(sw("show pfcwd stats")).toMatch(/Ethernet2:3\s+stormed\s+1\/0\s+0\/\d{4,}\s+0\/0\s+0\/\d{4,}\s+0\/0/);
    expect(ping()).toContain("100% packet loss");

    run("H3", "pfc_gen.py --stop");
    advance(800);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
    advance(700);
    expect(counters()).toMatchObject({ PFC_WD_STATUS: "operational", PFC_WD_QUEUE_STATS_DEADLOCK_DETECTED: "1", PFC_WD_QUEUE_STATS_DEADLOCK_RESTORED: "1" });
    expect(log()).toContain("PFC Watchdog storm restored on port Ethernet2, queue index 3");
    expect(projectApplDb(byName("S1")).PFC_WD_TABLE_INSTORM).toBeUndefined();
    advance(1000);
    expect(q3().pkts).toBeGreaterThan(tx);
    expect(ping()).toContain(" 0% packet loss");
  });

  it("forward: the queue ignores the pause and sends", () => {
    sw("config pfcwd start -a forward Ethernet2 200");
    traffic();
    advance(1000);
    storm();
    advance(1000);
    const tx = q3().pkts;
    advance(2000);
    expect(q3().pkts).toBeGreaterThan(tx);
    expect(q3().dropPkts).toBe(0);
    expect(sw("pfcwd show stats Ethernet2:3")).toMatch(/stormed\s+1\/0\s+\d{4,}\/0/);
    expect(ping()).toContain(" 0% packet loss");
  });

  it("alert: only reports; the queue stays stopped", () => {
    sw("config pfcwd start -a alert Ethernet2 200");
    traffic();
    advance(1000);
    storm();
    advance(1000);
    const tx = q3().pkts;
    advance(2000);
    expect(q3().pkts).toBe(tx);
    expect(q3().dropPkts).toBe(0);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
    run("H3", "pfc_gen.py --stop");
    advance(1000);
    expect(counters().PFC_WD_STATUS).toBe("operational");
  });

  it("finds a storm on an empty queue, and no storm in plain congestion", () => {
    sw("config pfcwd start Ethernet2 200");
    run("H1", "iperf3 -c 192.168.3.10 -u -b 800M -S 104 -t 5");
    run("H2", "iperf3 -c 192.168.3.10 -u -b 800M -S 104 -t 5");
    advance(7000);
    expect(counters().PFC_WD_QUEUE_STATS_DEADLOCK_DETECTED).toBe("0");
    storm();
    advance(1000);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
  });

  it("stop, missing PFC and disabled polling: nothing is detected and no entry is left", () => {
    sw("config pfcwd start Ethernet2 200");
    advance(500);
    sw("config pfcwd stop Ethernet2");
    traffic();
    storm();
    advance(2000);
    expect(log()).toContain("Stopped PFC Watchdog on port Ethernet2");
    expect(counters().PFC_WD_STATUS).toBeUndefined();
    expect(counters().PFC_WD_QUEUE_STATS_DEADLOCK_DETECTED).toBe("0");
    expect(projectConfigDb(byName("S1")).PFC_WD).toBeUndefined();
    sw("config pfcwd counter_poll disable");
    sw("config pfcwd start Ethernet2 200");
    advance(2000);
    expect(counters().PFC_WD_STATUS).toBe("operational");
    sw("config pfcwd counter_poll enable");
    advance(2000);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
    sw("config pfc priority Ethernet2 3 off");
    advance(500);
    expect(log()).toContain("No lossless TC found on port Ethernet2");
    expect(counters().PFC_WD_STATUS).toBeUndefined();
  });

  it("BIG_RED_SWITCH drops on every lossless queue until it is disabled", () => {
    traffic();
    advance(1000);
    sw("pfcwd big_red_switch enable");
    advance(500);
    const tx = q3().pkts;
    advance(1000);
    expect(q3().pkts).toBe(tx);
    expect(q3().dropPkts).toBeGreaterThan(0);
    expect(log()).toContain("BIG_RED_SWITCH mode enabled on port Ethernet2, queue index 3");
    sw("pfcwd big_red_switch disable");
    advance(1000);
    expect(q3().pkts).toBeGreaterThan(tx);
  });

  it("KLISH configures it; running-config, save and reload keep it", () => {
    sw("sonic-cli");
    for (const c of ["configure terminal", "priority-flow-control watchdog polling-interval 100", "interface Ethernet 2", "priority-flow-control watchdog action drop", "priority-flow-control watchdog on detect-time 300"]) sw(c);
    expect(sw("priority-flow-control watchdog restore-time 400")).toContain("restore_time is less than 2*detect_time(400)");
    sw("end");
    expect(projectConfigDb(byName("S1")).PFC_WD).toEqual({ Ethernet2: { action: "drop", detection_time: "300", restoration_time: "400" }, GLOBAL: { POLL_INTERVAL: "100" } });
    const rc = sw("show running-configuration interface Ethernet 2");
    expect(rc).toContain("priority-flow-control priority 3");
    expect(rc).toContain("priority-flow-control watchdog on detect-time 300");
    expect(sw("show qos interface Ethernet 2")).toMatch(/Status\s+: on\n\s+Action\s+: drop\n\s+Detection Time\s+: 300ms\n\s+Restoration Time\s+: 400ms/);
    sw("exit");
    sw("config save -y");
    sw("config pfcwd stop");
    sw("config reload -y");
    advance(3000);
    traffic();
    storm();
    advance(2000);
    expect(counters().PFC_WD_STATUS).toBe("stormed");
    sw("sonic-cli");
    expect(sw("show qos interface Ethernet 2 queue 3 priority-flow-control watchdog-statistics")).toMatch(/Ethernet2\s+3\s+stormed\s+1\s+0/);
    for (const c of ["configure terminal", "interface Ethernet 2", "priority-flow-control watchdog off", "end"]) sw(c);
    advance(500);
    expect(counters().PFC_WD_STATUS).toBeUndefined();
  });

  it("a storm goes on to the switch before; its watchdog, or the one at the source, ends it", () => {
    S().newLab();
    const [a, b] = [0, 1].map(() => S().addDevice("switch", { x: 0, y: 0 }, 4));
    const [h, r] = [1, 2].map((n) => {
      const id = S().addDevice("pc", { x: 0, y: 0 });
      S().setInterfaceIp(id, `${id}-if0`, `10.0.0.${n}`, 24);
      return id;
    });
    S().connect(h, `${h}-if0`, a, `${a}-if0`);
    S().connect(a, `${a}-if1`, b, `${b}-if1`);
    S().connect(r, `${r}-if0`, b, `${b}-if0`);
    const ex = (id: string, cmd: string) => out(S().execCommand(id, cmd));
    for (const id of [a, b]) {
      for (const c of ["exit", "config qos map dscp-tc add M 26 3", "config qos interface bind Ethernet0 dscp-tc M", "config qos interface bind Ethernet1 dscp-tc M", "config pfc priority Ethernet0 3 on", "config pfc priority Ethernet1 3 on"]) ex(id, c);
    }
    ex(a, "pfcwd start -a alert Ethernet1 200");
    advance(40_000);
    ex(r, "iperf3 -s");
    expect(ex(h, "iperf3 -c 10.0.0.2 -u -b 100M -S 104 -t 60")).toContain("receiver");
    ex(r, "pfc_gen.py -i eth0 -p 8 -t 65535 -n 600000");
    advance(2000);
    const pkts = () => (S().network.devices[a].config.features!["qos-queues"] as QueueCounters).Ethernet1[3].pkts;
    expect(ex(a, "pfcwd show stats")).toMatch(/Ethernet1:3\s+stormed\s+1\/0/);
    const at = pkts();
    advance(1000);
    expect(pkts()).toBe(at);
    ex(b, "pfcwd start Ethernet0 200"); // the storm source: it drops, so it no longer pauses the first switch
    advance(2000);
    expect(ex(b, "pfcwd show stats")).toMatch(/Ethernet0:3\s+stormed\s+1\/0/);
    expect(ex(a, "pfcwd show stats")).toMatch(/Ethernet1:3\s+operational\s+1\/1/);
    expect(pkts()).toBeGreaterThan(at);
  });
});
