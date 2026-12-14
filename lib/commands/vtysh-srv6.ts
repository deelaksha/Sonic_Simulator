/**
 * The SRv6 commands of vtysh (FRR): `segment-routing` / `srv6` with its locators, static
 * SIDs and encapsulation source (zebra_srv6_vty.c, staticd/static_vty.c and patch 0024), the
 * static routes that steer traffic into a SID list (patch 0020), and the locator show commands.
 */
import { err, line, muted } from "./types";
import type { Cmd, Reply } from "./vtysh";
import { networkAddress } from "../models/ip";
import { isValidIpv6, networkAddress6, normalizeIpv6 } from "../models/ipv6";
import { Route } from "../models/route";
import { vrfNames } from "../models/vrf";
import { Behavior, Locator, StaticSid, editSrv6, locatorLengths, parsePrefix6, splitPrefix, srv6State } from "../protocols/srv6-config";

/** Nodes below `configure terminal` and their prompts. A locator's stack entry is "srv6-loc:<name>". */
export const SRV6_PROMPTS = {
  sr: "(config-sr)",
  srv6: "(config-srv6)",
  "srv6-encap": "(config-srv6-encap)",
  "srv6-locs": "(config-srv6-locators)",
  "srv6-loc": "(config-srv6-locator)",
  "srv6-sids": "(config-srv6-sids)",
};
export type Srv6Node = keyof typeof SRV6_PROMPTS;
export const srv6NodeOf = (entry: string): Srv6Node | undefined => {
  const n = entry.split(":")[0];
  return n in SRV6_PROMPTS ? (n as Srv6Node) : undefined;
};

export const srv6Commands: Cmd[] = [];
const add = (node: Cmd["node"], syntax: string, run: Cmd["run"]) => srv6Commands.push({ node, syntax, run });
const bad = (...text: string[]): Reply => ({ output: text.map((t, i) => (i ? muted(t) : err(t))), failed: true });
const unknown = (a: { words?: string }) => bad(`% Unknown command: ${a.words}`);
const text = (l: string[]): Reply => ({ output: l.map((t) => line(t)) });

add("config", "segment-routing", () => ({ enter: "sr" }));
add("sr", "srv6", () => ({ enter: "srv6" }));
// zebra's `no srv6` deletes the locators; static SIDs (staticd) stay configured.
add("sr", "no srv6", (_a, ctx) => editSrv6(ctx.device, (s) => ((s.locators = {}), {})));
add("srv6", "locators", () => ({ enter: "srv6-locs" }));
add("srv6", "static-sids", () => ({ enter: "srv6-sids" }));
add("srv6", "encapsulation", () => ({ enter: "srv6-encap" }));

add("srv6-encap", "source-address WORD:src", (a, ctx) => (isValidIpv6(a.src!) ? editSrv6(ctx.device, (s) => ((s.source = normalizeIpv6(a.src!)), {})) : unknown(a)));
add("srv6-encap", "no source-address [WORD:src]", (_a, ctx) => editSrv6(ctx.device, (s) => (delete s.source, {})));

add("srv6-locs", "locator WORD:name", (a) => ({ enter: `srv6-loc:${a.name}` }));
add("srv6-locs", "no locator WORD:name", (a, ctx) =>
  srv6State(ctx.device).locators[a.name!] ? editSrv6(ctx.device, (s) => (delete s.locators[a.name!], {})) : bad("% Can't find SRv6 locator"),
);
add("srv6-loc", "prefix WORD:prefix [block-len (16-64):block] [node-len (16-64):node] [func-bits (0-64):func]", (a, ctx, top) => {
  const prefix = parsePrefix6(a.prefix!);
  if (!prefix) return unknown(a);
  const num = (v?: string) => (v === undefined ? undefined : Number(v));
  const lengths = locatorLengths(prefix, num(a.block), num(a.node), num(a.func));
  if (typeof lengths === "string") return bad(lengths);
  const name = top.slice("srv6-loc:".length);
  return editSrv6(ctx.device, (s) => ((s.locators[name] = { ...s.locators[name], prefix, ...lengths }), {}));
});
add("srv6-loc", "[no] behavior usid", (a, ctx, top) =>
  editSrv6(ctx.device, (s) => {
    const loc = s.locators[top.slice("srv6-loc:".length)];
    if (!loc) return bad("% (simulator) give the locator its prefix first");
    if (a.words!.startsWith("no")) delete loc.usid;
    else loc.usid = true;
    return {};
  }),
);

add("srv6-sids", "sid WORD:prefix locator WORD:loc behavior <uN>:b", setSid);
add("srv6-sids", "sid WORD:prefix locator WORD:loc behavior <uA>:b interface WORD:iface [nexthop WORD:nh]", setSid);
add("srv6-sids", "sid WORD:prefix locator WORD:loc behavior <uDT4|uDT6|uDT46>:b vrf WORD:vrf", setSid);
for (const tail of ["", " behavior <uN>:b", " behavior <uA>:b interface WORD:iface [nexthop WORD:nh]", " behavior <uDT4|uDT6|uDT46>:b vrf WORD:vrf"])
  add("srv6-sids", `no sid WORD:prefix [locator WORD:loc]${tail}`, (a, ctx) => {
    const prefix = parsePrefix6(a.prefix!);
    return prefix ? editSrv6(ctx.device, (s) => (delete s.sids[prefix], {})) : unknown(a);
  });

function setSid(a: Parameters<Cmd["run"]>[0], ctx: Parameters<Cmd["run"]>[1]): Reply {
  const prefix = parsePrefix6(a.prefix!);
  if (!prefix || (a.nh && !isValidIpv6(a.nh))) return unknown(a);
  const sid: StaticSid = { locator: a.loc!, behavior: a.b as Behavior };
  if (a.vrf) sid.vrf = a.vrf;
  if (a.iface) sid.iface = a.iface;
  if (a.nh) sid.nexthop = normalizeIpv6(a.nh);
  return editSrv6(ctx.device, (s) => ((s.sids[prefix] = sid), {}));
}

// --- static routes into a SID list -------------------------------------------------------

// FRR takes the options in any order; these are the usual ones.
const OPTIONS = ["[(1-255):distance] [nexthop-vrf WORD:nhvrf] [vrf WORD:vrf]", "vrf WORD:vrf [nexthop-vrf WORD:nhvrf] [(1-255):distance]"];
for (const options of OPTIONS) for (const family of ["ip", "ipv6"] as const) {
  const spec = family === "ip" ? "A.B.C.D/M:prefix" : "WORD:prefix";
  add("config", `${family} route ${spec} WORD:iface segments WORD:segs ${options}`, (a, ctx) => {
    const dest = destination(family, a.prefix!);
    if (!dest) return unknown(a);
    const segments = a.segs!.split("/");
    if (!segments.every(isValidIpv6)) return bad(`% (simulator) not a list of IPv6 addresses: ${a.segs}`);
    if (a.iface !== "sr0") return bad(`% (simulator) routes with segments leave through the interface sr0, not ${a.iface}`);
    const vrf = a.vrf && a.vrf !== "default" ? a.vrf : undefined;
    if (vrf && !vrfNames(ctx.device).includes(vrf)) return bad(`% (simulator) VRF ${vrf} does not exist, the route would stay inactive`);
    if ((a.nhvrf ?? vrf ?? "default") !== "default")
      return bad("% (simulator) sr0 is in the default VRF, so in this VRF the route would stay inactive", `(add "nexthop-vrf default")`);
    const route: Route = {
      ...dest, nextHop: null, interfaceId: "sr0", type: "static", metric: 0, installedAtMs: Date.now(),
      srv6: { segments: segments.map(normalizeIpv6) },
      ...(vrf ? { vrf } : {}),
      ...(a.distance && a.distance !== "1" ? { distance: Number(a.distance) } : {}),
    };
    edit(ctx.device, family, (t) => [...t.filter((r) => !same(r, route)), route]);
    return {};
  });
  add("config", `no ${family} route ${spec} WORD:iface [segments WORD:segs] ${options}`, (a, ctx) => {
    const dest = destination(family, a.prefix!);
    if (!dest) return unknown(a);
    const gone = { ...dest, vrf: a.vrf === "default" ? undefined : a.vrf };
    if (a.iface === "sr0") edit(ctx.device, family, (t) => t.filter((r) => !same(r, gone)));
    return {};
  });
}

function destination(family: "ip" | "ipv6", prefix: string): { destination: string; prefix: number } | undefined {
  if (family === "ipv6" && !parsePrefix6(prefix)) return undefined;
  const [addr, len] = splitPrefix(prefix);
  return { destination: family === "ip" ? networkAddress(addr, len) : networkAddress6(addr, len), prefix: len };
}
const same = (r: Route, o: Pick<Route, "destination" | "prefix" | "vrf">) => !!r.srv6 && r.destination === o.destination && r.prefix === o.prefix && r.vrf === o.vrf;

function edit(d: Parameters<Cmd["run"]>[1]["device"], family: "ip" | "ipv6", change: (table: Route[]) => Route[]): void {
  if (family === "ip") d.routingTable = change(d.routingTable);
  else d.routingTable6 = change(d.routingTable6 ?? []);
}

// --- show ----------------------------------------------------------------------------------

const locatorJson = (name: string, l: Locator, detail: boolean) => ({
  name,
  prefix: l.prefix,
  blockBitsLength: l.block,
  nodeBitsLength: l.node,
  functionBitsLength: l.func,
  argumentBitsLength: 0,
  ...(l.usid ? { behavior: "usid" } : {}),
  ...(detail ? { algoNum: 0 } : {}),
  statusUp: true,
  chunks: [
    detail
      ? { prefix: l.prefix, blockBitsLength: l.block, nodeBitsLength: l.node, functionBitsLength: l.func, argumentBitsLength: 0, keep: 0, proto: "system", instance: 0, sessionId: 0 }
      : { prefix: l.prefix, proto: "system" },
  ],
});
const json = (o: unknown) => text(JSON.stringify(o, null, 2).split("\n"));

add("view", "show segment-routing srv6 locator [<json>:json]", (a, ctx) => {
  const locs = Object.entries(srv6State(ctx.device).locators);
  if (a.json) return json({ locators: locs.map(([n, l]) => locatorJson(n, l, false)) });
  return text([
    "Locator:",
    "Name                 ID      Prefix                   Status",
    "-------------------- ------- ------------------------ -------",
    ...locs.map(([n, l], i) => `${n.padEnd(20)} ${String(i + 1).padStart(7)} ${l.prefix.padEnd(24)} Up`),
    "",
  ]);
});
add("view", "show segment-routing srv6 locator WORD:name detail [<json>:json]", (a, ctx) => {
  const l = srv6State(ctx.device).locators[a.name!];
  if (!l) return {};
  if (a.json) return json(locatorJson(a.name!, l, true));
  return text([
    `Name: ${a.name}`,
    `Prefix: ${l.prefix}`,
    `Block-Bit-Len: ${l.block}`,
    `Node-Bit-Len: ${l.node}`,
    `Function-Bit-Len: ${l.func}`,
    "Argument-Bit-Len: 0",
    ...(l.usid ? ["Behavior: uSID"] : []),
    "Chunks:",
    `- prefix: ${l.prefix}, owner: system`,
  ]);
});
add("view", "show segment-routing srv6 manager", (_a, ctx) =>
  text(["Parameters:", "  Encapsulation:", "    Source Address:", `      Configured: ${srv6State(ctx.device).source ?? "::"}`]),
);
