import "../lib/commands/sonic-cli/features";
import { beforeEach, expect, it } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { buildJourney, headerFields, journeySummary, layerRanges, packetsOf } from "../lib/trace/journey";
import { frameToBytes, inetChecksum } from "../lib/sflow/wire";

const S = () => useLabStore.getState();
let a = "", b = "", s = "";
beforeEach(() => {
  S().newLab();
  [a, b, s] = [S().addDevice("pc"), S().addDevice("pc"), S().addDevice("switch", undefined, 4)];
  for (const [d, n, i] of [[a, 10, 0], [b, 20, 1]] as const) {
    S().setInterfaceIp(d, `${d}-if0`, `10.0.${n}.1`, 24);
    S().setDefaultGateway(d, `10.0.${n}.254`);
    S().connect(d, `${d}-if0`, s, `${s}-if${i}`);
  }
  S().runCliScript(s, ["configure terminal", "interface Vlan 10", "ip address 10.0.10.254/24", "exit", "interface Ethernet 0", "switchport access Vlan 10", "exit", "interface Ethernet 1", "ip address 10.0.20.254/24", "end"]);
});

it("follows a routed ping: ingress, VLAN, lookup, rewrite, egress", () => {
  S().execCommand(a, "ping -c 1 10.0.20.1");
  const packets = packetsOf(S().events);
  expect(packets.filter((p) => /echo re/.test(p.summary))).toHaveLength(2); // request and reply are two packets
  const j = buildJourney(S().events, packets.find((p) => /echo request/.test(p.summary))!.key)!;
  expect(j.visits.map((v) => v.deviceId)).toEqual([a, s, b]);
  const sw = j.visits[1];
  expect(sw.ingress!.interfaceName).toBe("Ethernet0");
  expect(sw.steps.map((e) => e.type)).toEqual(expect.arrayContaining(["TTL_DECREMENT", "ROUTE_LOOKUP", "ROUTE_MATCH", "ARP_RESOLVED"]));
  expect(sw.egress.map((e) => e.port)).toEqual(["Ethernet1"]);
  expect(sw.egress[0].changes.map((c) => `${c.field} ${c.before}→${c.after}`)).toEqual(expect.arrayContaining(["TTL 64→63"]));
  expect(sw.egress[0].changes.map((c) => c.field).sort()).toEqual(["Checksum", "Destination", "Source", "TTL"]); // nothing else changes
  expect(j.visits[2].end!.type).toBe("ICMP_ECHO_REPLY");
});

it("shows where and why a packet died", () => {
  S().execCommand(a, "ping -c 1 10.0.99.1");
  const j = buildJourney(S().events, packetsOf(S().events).find((p) => /echo request/.test(p.summary))!.key)!;
  expect(j.visits.map((v) => v.deviceId)).toEqual([a, s]);
  expect(j.visits[1].end!.message).toMatch(/no route to 10\.0\.99\.1/);
  expect(j.visits[1].egress).toEqual([]);
});

it("puts correct checksums on the wire and knows which byte belongs to which header", () => {
  S().execCommand(a, "ping -c 1 10.0.20.1");
  const f = S().events.filter((e) => e.frame?.icmp).at(-1)!.frame!;
  const bytes = Array.from(frameToBytes(f));
  const r = Object.fromEntries(layerRanges(f).map((x) => [x.layer, x]));
  expect(inetChecksum(bytes.slice(14, 34))).toBe(0);
  expect(inetChecksum(bytes.slice(34))).toBe(0); // ICMP header + payload
  expect(r["Internet Control Message Protocol"]).toMatchObject({ start: 34, end: 42 });
  expect(headerFields(f).filter((x) => x.field === "Checksum")).toHaveLength(2);
});

it("does not show what the ARP reply taught in the trace of the ARP request", () => {
  S().execCommand(a, "ping -c 1 10.0.20.1");
  const j = buildJourney(S().events, packetsOf(S().events).find((p) => /^ARP, Request/.test(p.summary))!.key)!;
  const sent = j.visits[0].egress[0].event.timeMs;
  expect(j.visits[0].steps.map((e) => e.timeMs).every((t) => t <= sent)).toBe(true);
  expect(j.visits[0].steps.map((e) => e.type)).not.toContain("ARP_RESOLVED");
});

it("sums a packet up: ID, who to whom, protocol, ports on every device, and how it ended", () => {
  S().execCommand(a, "ping -c 1 10.0.20.1");
  const of = (re: RegExp) => journeySummary(buildJourney(S().events, packetsOf(S().events).find((p) => re.test(p.summary))!.key)!);
  expect(of(/echo request/)).toMatchObject({ protocol: "ICMP", source: "10.0.10.1", destination: "10.0.20.1", dropped: [] });
  expect(of(/echo request/).id).toMatch(/^0x[0-9a-f]{4}$/);
  expect(of(/echo request/).reached).toEqual([S().network.devices[b].name]);
  expect(of(/^ARP, Request/)).toMatchObject({ protocol: "ARP request", source: "10.0.10.1", destination: "10.0.10.254" });
  S().execCommand(a, "ping -c 1 10.0.99.1");
  const lost = of(/echo request/);
  expect(lost.reached).toEqual([]);
  expect(lost.dropped).toEqual([{ device: S().network.devices[s].name, reason: expect.stringMatching(/no route to 10\.0\.99\.1/) }]);
});

it("shows how an ARP reply left the device that answered", () => {
  S().execCommand(a, "ping -c 1 10.0.20.1");
  for (const p of packetsOf(S().events)) {
    const j = buildJourney(S().events, p.key)!;
    expect(j.visits[0].egress.length, p.summary).toBeGreaterThan(0);
    journeySummary(j);
  }
});
