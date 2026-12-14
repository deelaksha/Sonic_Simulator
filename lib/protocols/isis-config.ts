/**
 * IS-IS configuration (FRR `router isis TAG` and `ip router isis TAG` /
 * `isis …` on interfaces), stored in device.config.features.isis. Written by
 * vtysh (lib/commands/vtysh.ts), read by the daemon and the show renderers.
 *
 * Defaults are FRR 10.3's (yang/frr-isisd.yang, isisd/isis_constants.h): level-1-2,
 * wide metrics, metric 10, hello 3 s x 10, CSNP 10 s, PSNP 2 s, priority 64,
 * lsp-gen-interval 30 s. One instance, in the default VRF.
 */
import { Device, isRouter, isSwitch } from "../models/device";
import { NetInterface } from "../models/interface";
import { DEFAULT_VRF, vrfOf } from "../models/vrf";
import { peekFeatureState } from "../models/feature-state";
import { featureEnabled } from "./cpu-features";
import { isLoopback } from "./ospf-config";
import { Auth } from "./isis-wire";

export type Level = 1 | 2;
export const LEVELS: Level[] = [1, 2];
/** Circuit / router level as a bit mask: 1 = L1, 2 = L2, 3 = L1L2. */
export type LevelMask = 1 | 2 | 3;
/** A value per level: [level-1, level-2]. */
export type PerLevel = [number, number];

export interface IsisIfCfg {
  tag: string;
  circuitType?: LevelMask;
  p2p?: boolean;
  passive?: boolean;
  metric?: PerLevel;
  hello?: PerLevel;
  mult?: PerLevel;
  priority?: PerLevel;
  csnp?: PerLevel;
  psnp?: PerLevel;
  /** `isis hello padding during-adjacency-formation` / `no isis hello padding` */
  padding?: "adjacency" | "none";
  noThreeWay?: boolean;
  password?: Auth;
}

export interface IsisRedist {
  protocol: string;
  level: Level;
  metric?: number;
}

export interface IsisInstance {
  tag: string;
  nets: string[];
  isType?: LevelMask;
  metricStyle?: "narrow" | "transition";
  overload?: boolean;
  lspGen?: PerLevel;
  areaPassword?: Auth & { snp?: "send-only" | "validate" };
  domainPassword?: Auth & { snp?: "send-only" | "validate" };
  defaultInfo?: { level: Level; always?: boolean; metric?: number }[];
  redistribute?: IsisRedist[];
  logAdjacencyChanges?: boolean;
}

export interface IsisConfig {
  instance?: IsisInstance;
  ifs: Record<string, IsisIfCfg>;
}

export const ISIS_KEY = "isis";
export const LSP_GEN_DEFAULT = 30;
export const METRIC_DEFAULT = 10;
export const PRIORITY_DEFAULT = 64;

export const isisConfig = (d: Device) => peekFeatureState<IsisConfig>(d, ISIS_KEY);
export const isisCapable = (d: Device) => isRouter(d.type) || isSwitch(d.type);

/** What isisd runs with: undefined without an instance, without a NET, or while the bgp (FRR) container is stopped. */
export function liveIsisConfig(d: Device): (IsisConfig & { instance: IsisInstance }) | undefined {
  const c = isisConfig(d);
  return c?.instance?.nets.length && isisCapable(d) && featureEnabled(d, "bgp") ? (c as IsisConfig & { instance: IsisInstance }) : undefined;
}

/** "49.0001.0000.0000.0001.00" → area and system id as hex. */
export function parseNet(net: string): { area: string; sysid: string } {
  const h = net.replace(/\./g, "").toLowerCase();
  return { area: h.slice(0, -14), sysid: h.slice(-14, -2) };
}

export interface CircuitSpec {
  iface: NetInterface;
  type: "lan" | "p2p" | "loopback";
  level: LevelMask;
  passive: boolean;
  ips: { address: string; prefix: number }[];
  up: boolean;
  cfg: IsisIfCfg;
}

/** Interfaces with `ip router isis TAG` of the running instance, up or not. */
export function isisCircuits(d: Device, c: IsisConfig & { instance: IsisInstance }): CircuitSpec[] {
  const area = c.instance.isType ?? 3;
  return d.interfaces.flatMap((iface) => {
    const cfg = c.ifs[iface.name];
    if (cfg?.tag !== c.instance.tag || vrfOf(d, iface) !== DEFAULT_VRF) return [];
    const lo = isLoopback(iface);
    // isis_circuit_is_type_set: the circuit type only counts inside an L1L2 router.
    const level = area === 3 ? (cfg.circuitType ?? 3) : area;
    return [{ iface, type: lo ? "loopback" as const : cfg.p2p ? "p2p" as const : "lan" as const, level, passive: lo || !!cfg.passive, ips: iface.ipv4.map((a) => ({ address: a.address, prefix: a.prefix })), up: iface.adminState === "up" && iface.operState === "up", cfg }];
  });
}

// --- running-config (cli_show_* in isisd/isis_cli.c, in frr-isisd.yang order) ---

const levelName = (m: LevelMask) => (m === 1 ? "level-1" : m === 2 ? "level-2-only" : "level-1-2");

/** One line when both levels agree, else one per level; `levelLast` for commands that name the level after the value. */
function perLevel(cmd: string, v: PerLevel | undefined, levelLast = false): string[] {
  if (!v) return [];
  if (v[0] === v[1]) return [` ${cmd} ${v[0]}`];
  return v.map((x, i) => (levelLast ? ` ${cmd} ${x} level-${i + 1}` : ` ${cmd} level-${i + 1} ${x}`));
}

function isisInterfaceLines(c: IsisIfCfg): string[] {
  return [
    ` ip router isis ${c.tag}`,
    ...(c.circuitType ? [` isis circuit-type ${levelName(c.circuitType)}`] : []),
    ...perLevel("isis csnp-interval", c.csnp, true),
    ...perLevel("isis psnp-interval", c.psnp, true),
    ...(c.padding === "none" ? [" no isis hello padding"] : c.padding ? [" isis hello padding during-adjacency-formation"] : []),
    ...perLevel("isis hello-interval", c.hello),
    ...perLevel("isis hello-multiplier", c.mult),
    ...perLevel("isis metric", c.metric),
    ...perLevel("isis priority", c.priority, true),
    ...(c.p2p ? [" isis network point-to-point"] : []),
    ...(c.passive ? [" isis passive"] : []),
    ...(c.password ? [` isis password ${c.password.type} ${c.password.password}`] : []),
    ...(c.noThreeWay ? [" no isis three-way-handshake"] : []),
  ];
}

function isisRouterLines(i: IsisInstance): string[] {
  const pw = (cmd: string, a?: IsisInstance["areaPassword"]) => (a ? [` ${cmd} ${a.type} ${a.password}${a.snp ? ` authenticate snp ${a.snp}` : ""}`] : []);
  const gen = i.lspGen;
  const timers = (n: number) => `gen-interval ${n} refresh-interval 900 max-lifetime 1200`;
  return [
    `router isis ${i.tag}`,
    ...(i.isType ? [` is-type ${levelName(i.isType)}`] : []),
    ...i.nets.map((n) => ` net ${n}`),
    ...(i.overload ? [" set-overload-bit"] : []),
    ...(i.metricStyle ? [` metric-style ${i.metricStyle}`] : []),
    ...(!gen ? [] : gen[0] === gen[1] ? [` lsp-timers ${timers(gen[0])}`] : gen.map((n, l) => ` lsp-timers level-${l + 1} ${timers(n)}`)),
    ...pw("area-password", i.areaPassword),
    ...pw("domain-password", i.domainPassword),
    ...(i.defaultInfo ?? []).map((o) => ` default-information originate ipv4 level-${o.level}${o.always ? " always" : ""}${o.metric ? ` metric ${o.metric}` : ""}`),
    ...(i.redistribute ?? []).map((r) => ` redistribute ipv4 ${r.protocol} level-${r.level}${r.metric ? ` metric ${r.metric}` : ""}`),
    ...(i.logAdjacencyChanges ? [" log-adjacency-changes"] : []),
    "exit",
    "!",
  ];
}

/** The `interface …` blocks of `show running-config`. */
export function isisInterfaceBlocks(features: Record<string, unknown>): string[] {
  const ifs = (features[ISIS_KEY] as IsisConfig | undefined)?.ifs ?? {};
  return Object.keys(ifs).flatMap((n) => [`interface ${n}`, ...isisInterfaceLines(ifs[n]), "exit", "!"]);
}

/** The `router isis` block of `show running-config`. */
export function isisRouterBlock(features: Record<string, unknown>): string[] {
  const i = (features[ISIS_KEY] as IsisConfig | undefined)?.instance;
  return i ? isisRouterLines(i) : [];
}
