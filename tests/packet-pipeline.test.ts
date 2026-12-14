import "../lib/commands/sonic-cli/features";
import { beforeEach, expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { buildJourney, packetsOf, traceOf } from "../lib/trace/journey";
import { pipeline, StageId, visitOfHop } from "../lib/trace/pipeline";
import { keyspace } from "../lib/sonicdb/project";
import { chipTables } from "../lib/sonicdb/tables";

const S = () => useLabStore.getState();
let a = "", b = "", c = "", s = "";
const cfg = (...lines: string[]) => expect(S().runCliScript(s, ["configure terminal", ...lines, "end"])).toEqual([]);
/** The stages of the echo request (or another packet) inside the switch. */
function stages(match = /echo request/) {
  const j = buildJourney(S().events, packetsOf(S().events).filter((p) => match.test(p.summary)).at(-1)!.key)!;
  const p = pipeline(S().network.devices[s], j.visits.find((v) => v.deviceId === s)!);
  return { ...p, at: (id: StageId) => p.stages.find((x) => x.id === id)! };
}
beforeEach(() => {
  S().newLab();
  [a, b, c, s] = [S().addDevice("pc"), S().addDevice("pc"), S().addDevice("pc"), S().addDevice("switch", undefined, 4)];
  for (const [d, ip, i] of [[a, "10.0.10.1", 0], [b, "10.0.10.2", 1], [c, "10.0.20.1", 2]] as const) {
    S().setInterfaceIp(d, `${d}-if0`, ip, 24);
    S().setDefaultGateway(d, ip.replace(/\d+$/, "254"));
    S().connect(d, `${d}-if0`, s, `${s}-if${i}`);
  }
  cfg("interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "switchport access Vlan 10", "exit", "interface Ethernet 2", "ip address 10.0.20.254/24");
});

it("bridged packet: VLAN and FDB are used, routing is not, the CPU never sees it", () => {
  S().execCommand(a, "ping -c 1 10.0.10.2");
  const p = stages();
  expect(p.result).toBe("forwarded");
  expect(p.at("vlan").text).toMatch(/VLAN 10 of the port/);
  expect(p.at("fdb").text).toMatch(/is behind Ethernet1/);
  expect(p.at("route").state).toBe("passed");
  expect(p.at("cpu").state).toBe("off");
  expect(stages(/^ARP, Request/).result).toBe("flooded");
});

it("routed packet: longest prefix match, neighbour and rewrite come from the recorded lookups", () => {
  S().execCommand(a, "ping -c 2 10.0.20.1");
  const p = stages();
  expect(p.at("route").text).toMatch(/10\.0\.20\.1 matches 10\.0\.20\.0\/24 \(connected\)/);
  expect(p.at("neighbour").text).toContain(`next hop is at ${S().network.devices[c].interfaces[0].mac}`); // the second ping: the neighbour is known
  expect(p.at("rewrite").text).toMatch(/TTL/);
  expect(p.at("egress").text).toBe("Sent out of Ethernet2");
  expect(p.at("cpu").state).toBe("off");
});

it("a ping to the switch itself is trapped to the CPU with its trap, group and queue", () => {
  S().execCommand(a, "ping -c 1 10.0.10.254");
  const p = stages();
  expect(p.result).toBe("answered by the CPU");
  expect(p.at("cpu").text).toMatch(/trap ip2me, group ip2me, CPU queue 7/);
  expect(p.at("egress").state).toBe("off");
  expect(stages(/echo reply/).result).toBe("sent by the CPU");
});

it("ACL: the matching entry is shown when it permits and when it drops, and its SAI objects exist", () => {
  cfg("ip access-list A", "seq 10 permit icmp any any", "exit", "interface Ethernet 0", "ip access-group A in");
  S().execCommand(a, "ping -c 1 10.0.10.2");
  expect(stages().at("aclIn").text).toBe("A, RULE_10: permit");
  expect(stages().result).toBe("forwarded");
  const asic = () => [...keyspace(S().network.devices[s], "ASIC_DB")].filter(([k]) => /ACL/.test(k));
  expect(asic().map(([k]) => k.split(":")[1])).toEqual(expect.arrayContaining(["SAI_OBJECT_TYPE_ACL_TABLE", "SAI_OBJECT_TYPE_ACL_ENTRY"]));
  expect([...chipTables(S().network.devices[s]).keys()]).toEqual(expect.arrayContaining(["ACL|A|RULE_10"]));

  cfg("ip access-list A", "no seq 10", "seq 20 deny icmp any any");
  S().execCommand(a, "ping -c 1 10.0.10.2");
  const p = stages();
  expect(p.result).toBe("dropped");
  expect(p.drop!.reason).toBe("ACL_ANY");
  expect(p.at("aclIn")).toMatchObject({ state: "stopped" });
  expect(p.at("aclIn").text).toMatch(/RULE_20: deny/);
  expect(p.at("fdb")).toMatchObject({ state: "off", text: "Not reached" });

  cfg("interface Ethernet 0", "no ip access-group A in", "exit", "no ip access-list A");
  expect(asic()).toEqual([]);
  expect([...chipTables(S().network.devices[s]).keys()].filter((k) => k.startsWith("ACL"))).toEqual([]);
});

it("no route: the packet stops at the route lookup", () => {
  S().execCommand(a, "ping -c 1 10.9.9.9");
  const p = stages();
  expect(p.at("route").state).toBe("stopped");
  expect(p.drop!.reason).toBe("LPM4_MISS");
});

it("finds the visit a playback hop belongs to, on the way in and on the way out", () => {
  S().execCommand(a, "ping -c 1 10.0.10.2");
  const sent = S().events.filter((e) => e.type === "FRAME_SENT" && /echo request/.test(e.message));
  const j = buildJourney(S().events, packetsOf(S().events).find((p) => /echo request/.test(p.summary))!.key)!;
  expect(visitOfHop(j.visits, S().events, sent[0].id, s)).toBe(j.visits[1]);
  expect(visitOfHop(j.visits, S().events, sent[1].id, s)).toBe(j.visits[1]);
});

it("a request and its reply are two packets of one trace", () => {
  S().execCommand(a, "ping -c 2 10.0.20.1");
  const of = (r: RegExp) => packetsOf(S().events).filter((p) => r.test(p.summary)).map((p) => p.key);
  const [requests, replies] = [of(/echo request/), of(/echo reply/)];
  expect(new Set([...requests, ...replies]).size).toBe(4);
  const t = traceOf(S().events, replies[0]);
  expect(t.packets).toEqual([requests[0], replies[0]]);
  expect(traceOf(S().events, requests[0]).id).toBe(t.id);
  expect(traceOf(S().events, requests[1]).id).not.toBe(t.id);
});
