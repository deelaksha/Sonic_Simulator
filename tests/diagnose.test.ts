/** lib/diagnose + /api/diagnose: what fails, why, and whose fault it is. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useLabStore } from "../lib/store/lab-store";
import { allMissions } from "../lib/missions";
import { diagnose, Report } from "../lib/diagnose";
import { fixPrompt, toMarkdown } from "../lib/diagnose/markdown";
import { redactText } from "../lib/diagnose/redact";
import { GET } from "../app/api/diagnose/[sessionId]/route";
import { POST } from "../app/api/diagnose/route";
import ReportPage from "../app/report/[sessionId]/page";
import { renderToStaticMarkup } from "react-dom/server";
import { lan2, resetAll, routed } from "./helpers";
import { settle, solve, typeAt } from "./mission-helpers";

const S = () => useLabStore.getState();
const lab = () => ({ id: "session_1_abc", name: S().labName, network: S().network, terminals: S().terminals });
const run = (): Report => diagnose(lab());
const real = (r: Report) => r.findings.filter((f) => f.severity !== "info");

describe("diagnose", () => {
  beforeEach(() => S().newLab());

  it("a working lab has no findings", () => {
    expect(diagnose({ network: lan2().state }).verdict).toBe("no-problem-found");
    const r = diagnose({ network: routed().state });
    expect(r.findings).toEqual([]);
    expect(r.pings.every((p) => p.ok)).toBe(true);
  });

  it("explains a VLAN mismatch, and the suggested fix works", () => {
    S().loadSample();
    const sw = Object.values(S().network.devices).find((d) => d.type === "switch")!;
    S().setAccessVlan(sw.id, `${sw.id}-if1`, 100);
    typeAt("PC1", "ping 192.168.100.101");
    const r = run();
    expect(r.verdict).toBe("configuration");
    expect(r.findings[0]).toMatchObject({ severity: "error", blame: "configuration", device: "SW1" });
    expect(r.findings[0].title).toMatch(/in VLAN (1|100), not VLAN (1|100)/);
    expect(r.pings.find((p) => p.typed)).toMatchObject({ from: "PC1", to: "PC2", ok: false });
    expect(fixPrompt(r)).toBeUndefined(); // not the simulator's fault: nothing to fix there

    S().setAccessVlan(sw.id, `${sw.id}-if0`, 100);
    expect(run().verdict).toBe("no-problem-found");
  });

  it("a missing gateway on the far side is reported as a lost reply", () => {
    const { state, pc1, pc2 } = routed();
    pc2.config.defaultGateway = undefined;
    pc2.routingTable = pc2.routingTable.filter((x) => x.type !== "default");
    const r = diagnose({ network: state, terminals: { [pc1.id]: [{ id: "1", kind: "input", text: "user@pc1:~$ ping 192.168.2.10" }] } });
    expect(r.findings[0]).toMatchObject({ device: "PC2", blame: "configuration", severity: "error" });
    expect(r.findings[0].why).toMatch(/reply cannot come back/);
  });

  it("blames the simulator when the configuration is right but the packet is lost", () => {
    const { state, sw1 } = lan2();
    sw1.interfaces[1].operState = "down"; // both ends enabled and cabled: no configuration can cause this
    const r = diagnose({ id: "session_1_abc", network: state });
    expect(r.verdict).toBe("simulator");
    expect(fixPrompt(r)).toContain("session_1_abc");
    expect(toMarkdown(r)).toContain("Prompt for Claude to fix the simulator");
  });

  it("separates crashes, unsimulated commands and typing mistakes", () => {
    const { state } = lan2();
    const term = (cmd: string, out: string, lineKind: "error" | "muted" = "error") => [
      { id: "i", kind: "input" as const, text: `sw1# ${cmd}` },
      { id: "o", kind: "output" as const, text: out, lineKind },
    ];
    const r = diagnose({ network: state, terminals: { sw1: [...term("show foo", "show: Cannot read properties of undefined (reading 'x')"), ...term("show bar", '% "show bar" — recognized SONiC command; not simulated in this lab.', "muted"), ...term("shwo", '% Unrecognized command "shwo".')] } });
    const by = (c: string) => r.findings.find((f) => f.title.includes(`\`${c}\``))!;
    expect(by("show foo")).toMatchObject({ blame: "simulator", severity: "error" });
    expect(by("show bar")).toMatchObject({ blame: "simulator", severity: "warning" });
    expect(by("shwo")).toMatchObject({ blame: "configuration", severity: "info" });
  });

  it("does not change the lab it examines", () => {
    S().loadSample();
    const before = JSON.stringify(S().network);
    run();
    expect(JSON.stringify(S().network)).toBe(before);
  });

  it("hides secrets", () => {
    expect(redactText("username admin password Pa55w0rd role admin")).toBe("username admin password <hidden> role admin");
    expect(redactText("snmp-server community s3cret ro")).not.toContain("s3cret");
    expect(redactText("snmpwalk -v2c -c s3cret 10.0.0.1")).not.toContain("s3cret");
    expect(redactText("tacacs-server host 10.0.0.1 key: x")).not.toMatch(/key:\s*x/);
    expect(redactText("ip route 10.0.0.0/8 10.1.1.1")).toBe("ip route 10.0.0.0/8 10.1.1.1");
  });
});

describe("diagnose on the troubleshooting labs (known faults)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 19, 9, 0, 0));
    resetAll();
  });
  afterEach(() => vi.useRealTimers());

  const KNOWN: [string, RegExp][] = [
    ["ospf-trouble-hello", /timers differ: S1 hello\/dead 10\/40, S2 5\/20/],
    ["ospf-trouble-passive", /S3 Ethernet0 is a passive interface/],
    ["ospf-areas-trouble-area-id", /areas differ: S3 uses area 0\.0\.0\.0, S4 uses area 0\.0\.0\.2/],
    ["ospf-areas-trouble-stub-flag", /Area 0\.0\.0\.1 is a normal area on S1 but stub on S2/],
    ["bgp-trouble-remote-as", /S3 expects AS 65011/],
    ["acl-trouble-order", /ACL H1-POLICY seq 10 deny/],
    ["arp-trouble-isolated-host", /SW1 Ethernet2 is in VLAN 20, not VLAN 10/],
    ["arpnd-trouble-duplicate", /Duplicate address 192\.168\.10\.12/],
    ["arp-trouble-stale-gateway", /PC2 has a wrong ARP entry for 192\.168\.10\.1/],
    ["vrrp-trouble-vip", /no device is configured with 192\.168\.10\.1/],
    ["copp-trouble-arp", /CoPP/],
    ["stp-trouble-loop", /layer-2 loop in VLAN 10.*spanning tree is off on SW3/i],
  ];
  for (const [id, cause] of KNOWN)
    it(`${id}: finds the injected fault`, () => {
      S().startMission(id);
      settle(45_000);
      const r = run();
      expect(real(r).map((f) => `${f.title} ${f.why}`).join("\n")).toMatch(cause);
      expect(r.verdict).toBe("configuration");
    });

  it("never blames the simulator for any built-in lab, broken or solved", () => {
    for (const m of allMissions()) {
      S().startMission(m.id);
      settle(20_000);
      expect(real(run()).filter((f) => f.blame === "simulator").map((f) => f.title), m.id).toEqual([]);
      if (m.kind !== "troubleshoot") continue;
      solve(m.id);
      expect(real(run()).filter((f) => f.blame === "simulator").map((f) => f.title), `${m.id} solved`).toEqual([]);
    }
  }, 180_000);
});

describe("/api/diagnose", () => {
  beforeEach(() => S().newLab());
  afterEach(() => vi.unstubAllGlobals());
  const get = (id: string, q = "") => GET(new Request(`http://x/api/diagnose/${id}${q}`), { params: { sessionId: id } });

  it("GET loads the saved session and answers in Markdown or JSON", async () => {
    const { state } = lan2();
    const doc = { fields: { name: { stringValue: "My lab" }, updatedAt: { integerValue: "1794929513378" }, networkJson: { stringValue: JSON.stringify(state) }, terminals: { mapValue: { fields: { pc1: { arrayValue: { values: [{ mapValue: { fields: { id: { stringValue: "1" }, kind: { stringValue: "input" }, text: { stringValue: "u@pc1:~$ ping 192.168.1.20" } } } }] } } } } } } };
    const fetchMock = vi.fn(async (_url: string) => Response.json(doc));
    vi.stubGlobal("fetch", fetchMock);
    const md = await get("session_1794929513378_v3ypy");
    expect(md.headers.get("content-type")).toMatch(/markdown/);
    expect(await md.text()).toContain("# SONiC lab diagnosis: My lab");
    const json = await (await get("session_1794929513378_v3ypy", "?format=json")).json();
    expect(json).toMatchObject({ verdict: "no-problem-found", fixPrompt: null });
    expect(json.pings[0]).toMatchObject({ from: "PC1", typed: true, ok: true });
    expect(fetchMock.mock.calls[0][0]).toContain("/sonic_sessions/session_1794929513378_v3ypy?");
  });

  it("/report/<id> is the same report as a plain page, with every switch's addresses and each host's gateway", async () => {
    const { state } = lan2();
    vi.stubGlobal("fetch", async () => Response.json({ fields: { name: { stringValue: "My lab" }, networkJson: { stringValue: JSON.stringify(state) } } }));
    const html = renderToStaticMarkup(await ReportPage({ params: { sessionId: "session_1794929513378_v3ypy" } }));
    expect(html).toContain("# SONiC lab diagnosis: My lab");
    expect(html).toContain("no default gateway");
    S().loadSample();
    const sw = run().state.SW1;
    expect(sw).toContain("$ show ip interfaces");
    expect(sw).not.toMatch(/Unrecognized|Invalid|unknown command/i);
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    expect(renderToStaticMarkup(await ReportPage({ params: { sessionId: "session_1_abc" } }))).toContain("is private");
    expect(renderToStaticMarkup(await ReportPage({ params: { sessionId: "../x" } }))).toContain("not a lab session ID");
  });

  it("GET reports bad IDs, unknown sessions and an unreachable database", async () => {
    expect((await get("../../etc")).status).toBe(400);
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    expect((await get("session_1_abc")).status).toBe(404);
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    expect((await get("session_1_abc")).status).toBe(502);
  });

  it("GET does not report on a private lab, also when the old rules still hand it out", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    expect((await get("session_1_abc")).status).toBe(403);
    const doc = { fields: { owner: { stringValue: "somebody" }, shared: { booleanValue: false }, networkJson: { stringValue: JSON.stringify(lan2().state) } } };
    vi.stubGlobal("fetch", async () => Response.json(doc));
    const r = await get("session_1_abc");
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain("somebody");
  });

  it("POST accepts the lab's Export file and rejects anything else", async () => {
    S().loadSample();
    const post = (body: string) => POST(new Request("http://x/api/diagnose?format=json", { method: "POST", body }));
    const ok = await post(S().exportLab());
    expect(ok.status).toBe(200);
    expect((await ok.json()).topology.links).toHaveLength(2);
    expect((await post("not json")).status).toBe(400);
    expect((await post("{}")).status).toBe(400);
  });
});
