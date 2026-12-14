/**
 * Front-panel cages, their SerDes lanes and dynamic port breakout.
 *
 * SONiC names a port after its first lane, so a switch whose ports are
 * Ethernet0, Ethernet4, Ethernet8 ... has 4-lane cages and room for the names of
 * the child ports (sonic-config-engine portconfig.py BreakoutCfg: child name =
 * Ethernet<base + first lane>). A switch whose ports are Ethernet0, Ethernet1 ...
 * has single-lane ports: nothing to split, as on an SFP switch.
 * lib/sonicdb/breakout.ts changes the mode.
 *
 * The breakout of a cage is CONFIG_DB BREAKOUT_CFG|<parent> brkout_mode, kept in
 * config.features["port-breakout"]. The child ports are ordinary interfaces.
 */
import { Device, isSwitch } from "./device";
import { NetInterface } from "./interface";
import { peekFeatureState } from "./feature-state";

export const BREAKOUT_KEY = "port-breakout";

/** Only cages that differ from their default mode have an entry. `speed`/`lanes` are the native ones. */
export type BreakoutStore = Record<string, { mode: string; speed: number; lanes: number; owner?: string }>;

export interface Cage {
  parent: string; // "Ethernet0"
  index: number; // front panel number, from 1
  base: number; // number of the first port name
  lanes: number;
  speed: number; // native speed, Mbps
  modes: string[]; // platform.json breakout_modes, the default first
  mode: string;
  ports: NetInterface[];
}

const num = (name: string) => Number(/\d+$/.exec(name)?.[0] ?? 0);
const store = (d: Device) => peekFeatureState<BreakoutStore>(d, BREAKOUT_KEY) ?? {};
const gbps = (mbps: number) => (mbps >= 1000 ? `${mbps / 1000}G` : `${mbps}M`);

/** "4x25G[10G]" -> 4 ports of 25G that can also run at 10G. */
export function parseMode(mode: string): { count: number; speed: number; alt: number[] } | null {
  const m = /^(\d+)x(\d+)([GM])(?:\[([\dG, ]+)\])?$/i.exec(mode);
  return m && { count: Number(m[1]), speed: Number(m[2]) * (m[3] === "M" ? 1 : 1000), alt: (m[4] ?? "").split(",").filter(Boolean).map((s) => parseInt(s, 10) * 1000) };
}

/** Lanes and breakout modes of a cage, the default first (platform.json of SFP, QSFP28 and QSFP-DD platforms). */
function platform(speed: number, room: number): { lanes: number; modes: string[] } {
  if (speed === 400_000 && room >= 8) return { lanes: 8, modes: ["1x400G", "2x200G[100G]", "4x100G[50G]", "8x50G"] };
  if (speed === 400_000 && room >= 4) return { lanes: 4, modes: ["1x400G", "2x200G[100G]"] };
  if (speed === 100_000 && room >= 4) return { lanes: 4, modes: ["1x100G[40G]", "2x50G", "4x25G[10G]"] };
  if (speed === 40_000 && room >= 4) return { lanes: 4, modes: ["1x40G", "4x10G"] };
  return { lanes: 1, modes: [speed === 25_000 ? "1x25G[10G]" : speed === 10_000 ? "1x10G[1G]" : `1x${gbps(speed)}`] };
}

/** The modes as KLISH lists them: "4x25G[10G]" is 4x25G and 4x10G. */
export const plainModes = (modes: string[]) => modes.flatMap((m) => {
  const p = parseMode(m)!;
  return [p.speed, ...p.alt].map((s) => `${p.count}x${gbps(s)}`);
});

/** All cages of a switch in front panel order. */
export function cages(d: Device): Cage[] {
  if (!isSwitch(d.type)) return [];
  const st = store(d);
  const ports = d.interfaces.filter((i) => !i.logical && !i.management && /^Ethernet\d+$/.test(i.name)).sort((a, b) => num(a.name) - num(b.name));
  const parents = ports.filter((p) => (p.subport ?? 0) <= 1);
  // One spacing and one native speed per switch: the cages of a front panel are alike.
  const gap = parents.length > 1 ? Math.min(...parents.slice(1).map((p, k) => num(p.name) - num(parents[k].name))) : 8;
  const native = Math.max(0, ...parents.map((p) => st[p.name]?.speed ?? p.speed));
  return parents.map((p, k) => {
    const base = num(p.name);
    const e = st[p.name];
    const speed = e?.speed ?? (gap > 1 ? native : p.speed);
    const { lanes, modes } = platform(speed, e?.lanes ?? gap);
    return {
      parent: p.name,
      index: k + 1,
      base,
      lanes,
      speed,
      modes,
      mode: e?.mode ?? modes[0],
      ports: ports.filter((x) => x === p || ((x.subport ?? 0) > 1 && num(x.name) > base && num(x.name) < base + lanes)),
    };
  });
}

/** Ports a mode makes of a cage (portconfig.py BreakoutCfg.get_config), without configuration. */
export function childPorts(c: Cage, mode: string): { name: string; offset: number; lanes: number[]; speed: number; subport?: number }[] {
  const m = parseMode(mode)!;
  const per = c.lanes / m.count;
  return Array.from({ length: m.count }, (_, k) => ({
    name: `Ethernet${c.base + k * per}`,
    offset: k * per,
    lanes: Array.from({ length: per }, (_, l) => c.base + k * per + l + 1),
    speed: m.speed,
    ...(m.count > 1 ? { subport: k + 1 } : mode !== c.modes[0] ? { subport: 0 } : {}),
  }));
}

/** alias, index and lanes of every front port, as in CONFIG_DB PORT. A child is "etp1a", "etp1b" ... */
export function portHardware(d: Device): Record<string, { alias: string; index: number; lanes: string; subport?: number }> {
  const out: Record<string, { alias: string; index: number; lanes: string; subport?: number }> = {};
  for (const c of cages(d)) {
    const split = c.ports.length > 1;
    c.ports.forEach((p, k) => {
      const from = num(p.name);
      const to = k + 1 < c.ports.length ? num(c.ports[k + 1].name) : c.base + c.lanes;
      out[p.name] = {
        alias: `etp${c.index}${split ? "abcdefgh"[k] : ""}`,
        index: c.index,
        lanes: Array.from({ length: to - from }, (_, l) => from + l + 1).join(","),
        ...(split ? { subport: k + 1 } : {}),
      };
    });
  }
  return out;
}

/** The platform.json mode that contains a KLISH mode: "4x10G" belongs to "4x25G[10G]". */
export const findMode = (cage: Cage, mode: string) =>
  cage.modes.find((m) => {
    const [p, w] = [parseMode(m)!, parseMode(mode)];
    return w && p.count === w.count && (p.speed === w.speed || p.alt.includes(w.speed));
  });
