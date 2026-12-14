/** `counterpoll`: the chip always counts; COUNTERS_DB and its readers see the last poll. */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resetIds } from "../lib/engine";
import { resetMacCounter } from "../lib/models/factory";
import { setGrammar } from "../lib/sonic/grammar";
import { projectConfigDb } from "../lib/sonicdb/config-db";
import { projectCountersDb, projectFlexCounterDb } from "../lib/sonicdb/asic-db";
import { QueueCounters, emptyQueue } from "../lib/protocols/qos-model";
import { S, advance, byName, out } from "./control-helpers";

beforeAll(() => setGrammar(JSON.parse(readFileSync("data/sonic-cli-grammar.json", "utf8"))));

let sw = "";
let pc = "";
const run = (cmd: string) => out(S().execCommand(sw, cmd));
const ping = (n = 3) => S().execCommand(pc, `ping -c ${n} 10.0.0.2`);
const chip = () => byName("SW1").interfaces[0].statistics.rxFrames;
const cells = (text: string, port = "Ethernet0") => text.split("\n").find((l) => l.trim().startsWith(`${port} `))!.trim().split(/\s{2,}/);
const rxOk = () => cells(run("show interfaces counters"))[2];
const dbRx = () => {
  const c = projectCountersDb(byName("SW1"));
  const r = c.COUNTERS[String(c.COUNTERS_PORT_NAME_MAP[""].Ethernet0)];
  return r ? Number(r.SAI_PORT_STAT_IF_IN_UCAST_PKTS) + Number(r.SAI_PORT_STAT_IF_IN_NON_UCAST_PKTS) : undefined;
};
/** Set one queue of the chip (as the bandwidth model does). */
const queue = (pkts: number, wm: number) => {
  const q = ((byName("SW1").config.features ??= {})["qos-queues"] ??= {}) as QueueCounters;
  q.Ethernet0 = Array.from({ length: 8 }, (_, k) => (k === 3 ? { ...emptyQueue(), pkts, bytes: pkts * 100, wm } : emptyQueue()));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  resetIds();
  resetMacCounter(1);
  S().newLab();
  sw = S().addDevice("switch", { x: 0, y: 0 }, 4);
  [pc] = [1, 2].map((n) => {
    const id = S().addDevice("pc", { x: 0, y: 0 });
    S().setInterfaceIp(id, `${id}-if0`, `10.0.0.${n}`, 24);
    S().connect(id, `${id}-if0`, sw, `${sw}-if${n - 1}`);
    return id;
  });
  run("exit");
  ping();
  advance(2000);
});
afterEach(() => vi.useRealTimers());

describe("port counters", () => {
  it("follow the chip after at most one second by default", () => {
    expect(Number(rxOk())).toBe(chip());
    ping();
    expect(Number(rxOk())).toBeLessThan(chip());
    advance(1000);
    expect(Number(rxOk())).toBe(chip());
  });

  it("change only once per interval", () => {
    run("counterpoll port interval 10000");
    ping();
    for (let t = 0; t < 100 && Number(rxOk()) !== chip(); t++) advance(100); // until the poll has just been done
    const seen = chip();
    expect(Number(rxOk())).toBe(seen);
    ping();
    advance(5000);
    expect(chip()).toBeGreaterThan(seen);
    expect(Number(rxOk())).toBe(seen);
    expect(dbRx()).toBe(seen);
    advance(5000);
    expect(Number(rxOk())).toBe(chip());
  });

  it("freeze in every reader while disabled and catch up when enabled", () => {
    run("counterpoll port disable");
    const seen = Number(rxOk());
    ping(5);
    advance(20_000);
    expect(chip()).toBeGreaterThan(seen);
    expect(Number(rxOk())).toBe(seen);
    expect(dbRx()).toBe(seen);
    run("sonic-cli");
    expect(run("show interface Ethernet 0")).toContain(`${seen} packets`);
    run("exit");
    run("counterpoll port enable");
    advance(1000);
    expect(Number(rxOk())).toBe(chip());
  });

  it("are N/A after a reload of a configuration with the polling disabled", () => {
    run("counterpoll port disable");
    run("config save -y");
    run("config reload -y");
    advance(3000);
    ping();
    advance(3000);
    expect(rxOk()).toBe("N/A");
    expect(dbRx()).toBeUndefined();
    expect(run("show counterpoll")).toMatch(/^PORT\s+1000\s+disable/m);
  });
});

describe("the other groups", () => {
  it("queue counters and watermarks have their own intervals (10 s and 60 s)", () => {
    queue(10, 500);
    advance(61_000);
    queue(99, 900);
    advance(200);
    const pkts = () => cells(run("show queue counters Ethernet0").split("\n").find((l) => l.includes("UC3"))!)[2];
    const wm = () => cells(run("show queue watermark unicast"))[4];
    expect([pkts(), wm()]).toEqual(["10", "500"]);
    advance(10_000);
    expect([pkts(), wm()]).toEqual(["99", "500"]);
    advance(60_000);
    expect(wm()).toBe("900");
    run("counterpoll queue disable");
    queue(200, 900);
    advance(30_000);
    expect(pkts()).toBe("99");
  });

  it("CONFIG_DB and FLEX_COUNTER_DB carry the settings; bad values are refused", () => {
    run("counterpoll watermark interval 5000");
    run("counterpoll rif disable");
    const c = projectConfigDb(byName("SW1")).FLEX_COUNTER_TABLE;
    expect(c.QUEUE_WATERMARK).toEqual({ FLEX_COUNTER_STATUS: "enable", POLL_INTERVAL: "5000" });
    expect(c.RIF.FLEX_COUNTER_STATUS).toBe("disable");
    const f = projectFlexCounterDb(byName("SW1")).FLEX_COUNTER_GROUP_TABLE;
    expect(f.PG_WATERMARK_STAT_COUNTER.POLL_INTERVAL).toBe("5000");
    expect(f.RIF_STAT_COUNTER.FLEX_COUNTER_STATUS).toBe("disable");
    expect(run("counterpoll show")).toMatch(/QUEUE_WATERMARK_STAT\s+5000\s+enable/);
    expect(run("counterpoll port interval 50")).toContain("Invalid input");
    expect(projectConfigDb(byName("SW1")).FLEX_COUNTER_TABLE.PORT).toEqual({ FLEX_COUNTER_STATUS: "enable" });
  });
});
