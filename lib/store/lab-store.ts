/**
 * The one network store (spec §61 single source of truth). The topology canvas,
 * inspector, terminal, timeline, and packet viewer all read and mutate this.
 *
 * Deep, in-place engine mutations (MAC/ARP learning, stats) are committed by
 * replacing the `network` reference with a fresh structuredClone so React
 * re-renders reliably.
 */
"use client";
import { create } from "zustand";
import { clonePlain } from "../models/clone";
import { NetworkState, linkInterfaces, unlinkConnection, connectionFor, refreshLink } from "../models/topology";
import { Device, DeviceType } from "../models/device";
import { createDevice, rebuildConnectedRoutes, rebuildConnectedRoutes6, resetMacCounter, reserveMacsOf } from "../models/factory";
import { SONIC_FEATURES } from "../sonic/feature-registry";
import { addVlan, addMember } from "../models/vlan-ops";
import { Simulation, SimEvent, CaptureRecord } from "../engine";
import { execute, CommandContext, CommandResult, LineKind, OutputLine, LiveCaptureSpec } from "../commands";
import { compileFilter, FramePredicate } from "../commands/bpf";
import { cpuSees, formatCaptureRecord } from "../commands/tcpdump";
import { TrafficSpec, sendTrafficPacket, validateTrafficSpec, SendFailure } from "../protocols/traffic";
import { sflowAgentTick } from "../sflow/agent";
import { nextControlDue, runControlTick } from "../control";
import { getLab, LabApi } from "../labs";
import { getMission, holds, makeCheckCtx } from "../missions";
import { sameSubnet } from "../models/ip";
import { autoGateway, autoLease, isStatic, markStatic, wantsAutoDhcp, wantsAutoGateway } from "../models/auto-dhcp";
import { startCollector, stopCollector, resetCollector } from "../sflow/collector";
import { isSwitch } from "../models/device";
import { cliModeFor, runSonicCli, enterSonicCli, CliStack, cliPrompt } from "../commands/sonic-cli";
import { isValidMac, isUnicast, normalizeMac } from "../models/mac";
import { Access, CloudSyncStatus } from "../firebase/types";
import { saveSession, loadSession, deleteSession, LoadError, newSessionId } from "../firebase/session-service";
import { getAppStorage } from "../firebase/storage-fallback";
import { autoLayout } from "../topology/auto-layout";
import { nodeWidth } from "../topology/node-size";
import { parseLabFile } from "./lab-file";
import { packetHops } from "../switch3d/model";
import { appendChanges, ConfigChange, configHome, diffConfig, projectConfig } from "./config-changes";
import { deviceOfTerminal } from "./terminal-id";
import { upgradeDevices } from "./upgrade";

let configChangeSeq = 0;
/** Higher than any in the list, also when that came from a saved lab or from another tab. */
const nextConfigChangeId = () => (configChangeSeq = Math.max(configChangeSeq, useLabStore.getState().configChanges.at(-1)?.id ?? 0) + 1);
export const CAPTURE_LIMIT = 4000; // room for steady control traffic (STP BPDUs, LLDP, OSPF…) plus the last commands

export interface TerminalLine {
  id: string;
  kind: "input" | "output";
  text: string;
  lineKind?: LineKind;
}

export interface ConnectResult {
  ok: boolean;
  error?: string;
}

/** What the switch creation dialog asks for. */
export interface SwitchOptions {
  name: string;
  hwsku: string;
  /** Port numbers go up by this much: 1 = Ethernet0, 1, 2…; 4 = Ethernet0, 4, 8… (one number per lane). */
  portStep: number;
  speedMbps: number;
}

interface LabState {
  network: NetworkState;
  labName: string;
  selectedDeviceId?: string;
  selectedEventId?: string;
  /** The cable shown in the inspector (a device and a cable are never selected together). */
  selectedConnectionId?: string;
  /** The port of the selected device the user pointed at. */
  selectedInterfaceId?: string;
  events: SimEvent[];
  captures: CaptureRecord[];
  /** By terminal id (./terminal-id.ts): the device id, or "<device id>~2" for its second terminal. */
  terminals: Record<string, TerminalLine[]>;
  /** Per-terminal shell command history (persists when switching devices). */
  terminalHistory: Record<string, string[]>;
  /** Per-device sonic-cli mode stack ([] = bash). Switches default to sonic-cli. */
  cliMode: Record<string, CliStack>;
  /** Running tcpdump sessions, one per device terminal. */
  liveCaptures: Record<string, LiveCaptureSession>;
  /** The traffic generator run (null when idle). */
  traffic: TrafficRun | null;
  /** Last sFlow agent export problems per switch (diagnostics for the monitor). */
  sflowErrors: Record<string, string[]>;
  /** Recent events from the protocol daemons (OSPF/BGP/BFD/LLDP/…), newest last. */
  controlEvents: SimEvent[];
  /** Which stream the packet timeline shows. */
  timelineSource: "commands" | "protocols";
  setTimelineSource(src: "commands" | "protocols"): void;
  /**
   * Switch data-plane model: "vs" (SONiC-VS: the Linux kernel forwards, tcpdump
   * on EthernetN sees everything) or "hardware" (an ASIC forwards; tcpdump on
   * EthernetN only sees frames trapped to the CPU or sent by it).
   */
  setDataplaneMode(deviceId: string, mode: "vs" | "hardware"): void;
  terminalFocusNonce: number;
  deviceSeq: number;
  lineSeq: number;

  // selection
  selectDevice(id?: string): void;
  selectEvent(id?: string): void;
  selectConnection(id?: string): void;
  selectInterface(deviceId: string, interfaceId: string): void;

  // undo / redo: every user change (canvas edits and configuration commands) is one step
  past: NetworkState[];
  future: NetworkState[];
  undo(): void;
  redo(): void;
  /** Run several edits as one undo step. */
  transact(fn: () => void): void;

  // topology
  addDevice(type: DeviceType, position?: { x: number; y: number }, ports?: number, sw?: SwitchOptions): string;
  removeDevice(id: string): void;
  renameDevice(id: string, name: string): ConnectResult;
  moveDevice(id: string, x: number, y: number): void;
  /** Arrange every device in layers (lib/topology/auto-layout.ts). */
  autoLayout(): void;
  /** Cable two ports. `autoDhcp` (the topology editor): a PC port without a manual
   *  address then runs DHCP (lib/models/auto-dhcp.ts). */
  connect(aDeviceId: string, aIfaceId: string, bDeviceId: string, bIfaceId: string, opts?: { autoDhcp?: boolean }): ConnectResult;
  disconnect(connectionId: string): void;
  /** Colour one cable (shown in every view); undefined = back to the automatic colour. */
  setCableColor(connectionId: string, color: string | undefined): void;

  // interface / device config
  setInterfaceIp(deviceId: string, ifaceId: string, address: string, prefix: number): void;
  clearInterfaceIp(deviceId: string, ifaceId: string, address: string): void;
  setInterfaceMac(deviceId: string, ifaceId: string, mac: string): { ok: boolean; error?: string };
  setAdminState(deviceId: string, ifaceId: string, up: boolean): void;
  setDefaultGateway(deviceId: string, gateway: string | undefined): void;

  // terminal — the shell (Terminal.tsx) is the only caller.
  /** Run a command through the engine (updates network/events/captures) and
   *  return its output lines. Does NOT touch the terminal scrollback, so the
   *  shell can render/stream the output itself. */
  execCommand(terminalId: string, input: string): { output: OutputLine[]; clear: boolean; passwordPrompt?: CommandResult["passwordPrompt"] };
  /** Append lines to a device's scrollback (persists across device switches). */
  appendTerminal(
    deviceId: string,
    entries: { text: string; kind: "input" | "output"; lineKind?: LineKind }[],
  ): void;
  /** Clear only the visible scrollback for a device (keeps history + network). */
  clearScreen(deviceId: string): void;
  /** Record a command in the device's history. */
  pushHistory(deviceId: string, command: string): void;
  openTerminal(): void;
  /** Ctrl+C on a running tcpdump: print the capture summary and end it. */
  stopLiveCapture(terminalId: string): void;
  /** Run KLISH lines on a switch from a fresh `exec` stack (GUI-driven config);
   *  the transcript is echoed into that switch's terminal (unless `silent`). Returns error lines. */
  runCliScript(deviceId: string, lines: string[], opts?: { silent?: boolean }): OutputLine[];
  /** Configuration changes made in this lab (newest last), for the Config Changes panel. */
  configChanges: ConfigChange[];
  clearConfigChanges(): void;

  // traffic generator + sFlow agent (wall-clock driven)
  /** Start generating traffic; returns an error message or null. */
  startTraffic(spec: TrafficSpec): string | null;
  stopTraffic(): void;
  /** One hsflowd tick on every switch (counter polling + datagram export). */
  sflowTick(): void;
  /**
   * Run every due control-plane daemon (ARP aging, LLDP, BFD, OSPF, BGP, SNMP
   * traps) at wall-clock now. The page calls this every 100 ms; it only clones
   * and commits the network when a daemon is due and something changed.
   */
  controlTick(): void;
  setCollector(deviceId: string, listening: boolean, port: number): void;
  clearCollector(deviceId: string): void;
  /** Host config helper: put a switch port in an access VLAN (creating it). */
  setAccessVlan(deviceId: string, ifaceId: string, vlan: number): void;

  clearTimeline(): void;

  // lab lifecycle (spec §45)
  newLab(): void;
  loadSample(): void;
  /** SONiC VLAN feature lab: PC1/PC2 in VLAN10, PC3 in VLAN20 on one switch. */
  loadVlanLab(): void;
  /** Load a ready-to-use topology for a SONiC feature (bgp/ospf/ipvx/...). */
  loadFeatureLab(featureId: string): void;
  /** Main area: the editable topology canvas, or the realistic rack-and-desk scene. */
  canvasMode: "topology" | "realistic";
  setCanvasMode(mode: "topology" | "realistic"): void;
  /**
   * Packet animation shared by every view (topology, realistic scene, hardware view):
   * the hop of the last command being shown (-1 = idle), playback speed, and a
   * counter bumped on every (re)start so SVG animations restart.
   */
  packetAnim: { index: number; speed: number; run: number; paused?: boolean };
  startPacketAnim(): void;
  advancePacketAnim(): void;
  /** Show one particular hop and stay there (step back / forward). */
  showPacketHop(index: number): void;
  setPacketPaused(paused: boolean): void;
  stopPacketAnim(): void;
  setPacketSpeed(speed: number): void;
  /** Order the learner arranged devices in, in the realistic scene (rack units, desk). */
  sceneOrder: string[];
  setSceneOrder(ids: string[]): void;
  /** Main area (topology / realistic scene / hardware view) shown full screen. */
  mainMaximized: boolean;
  setMainMaximized(on: boolean): void;
  /** Device shown in the 3D device view (components/switch3d), if open. */
  deviceViewId: string | null;
  openDeviceView(deviceId: string): void;
  closeDeviceView(): void;
  /** Running lab mission / troubleshooting lab (lib/missions), if any. */
  mission: ActiveMission | null;
  /** Solved missions for this viewer: id → completion time (kept in browser storage). */
  missionProgress: Record<string, number>;
  /** Load the mission's lab (and break it, for troubleshooting labs) and start checking. */
  startMission(id: string): void;
  stopMission(): void;
  revealHint(objectiveId: string): void;
  showSolution(): void;
  /** Re-check the running mission's objectives (called every second). */
  missionTick(): void;
  exportLab(): string;
  importLab(json: string): boolean;

  // Cloud & Session management (Firebase)
  currentSessionId: string | null;
  cloudSyncStatus: CloudSyncStatus;
  cloudError: string | null;
  lastSavedAt: number | null;
  autoSave: boolean;
  /** The lab is also kept in the cloud (the user saved it there, or opened it from there). */
  inCloud: boolean;
  /** Who else can open the copy in the cloud. */
  access: Access;
  /** Save this lab. `browserOnly` = do not upload it (autosave of a lab that was never put in the cloud). */
  saveToCloud(name?: string, opts?: { browserOnly?: boolean; access?: Access }): Promise<{ ok: boolean; id?: string; error?: string }>;
  /** `copied`: it was somebody else's shared lab, and this is now an own copy with another ID. */
  loadFromCloud(sessionId: string): Promise<{ ok: boolean; error?: string; reason?: LoadError["reason"]; copied?: boolean }>;
  deleteFromCloud(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  setAutoSave(enabled: boolean): void;
  restoreLastSession(): Promise<boolean>;
  setCurrentSessionId(id: string | null): void;
}

export interface LiveCaptureSession {
  spec: LiveCaptureSpec;
  matched: number;
}

export interface TrafficRun {
  spec: TrafficSpec;
  running: boolean;
  sent: number;
  failed: number;
  lastFailure?: SendFailure;
  /** Drop / unreachable events the engine raised for this run, with counts. */
  drops: Record<string, number>;
  startedAtMs: number;
  /** Destination host counters at start, to report deltas. */
  dstBaseline?: { deviceId: string; packets: number };
}

/** True while a wall-clock tick (protocol daemons, traffic, sFlow) updates the store, not the user. */
export const background = { active: false };
const inBackground = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => {
  const before = background.active;
  background.active = true;
  try {
    fn(...a);
  } finally {
    background.active = before;
  }
};

/** Compiled tcpdump filters (functions stay out of the serializable state). */
const capturePredicates = new Map<string, FramePredicate>();
let trafficTimer: ReturnType<typeof setTimeout> | null = null;
/** Cap on packets simulated per generator tick (keeps the UI responsive). */
const TRAFFIC_BATCH_MAX = 200;
/** Longest time one batch may take (ms), and the time between the last two. */
const TRAFFIC_BUDGET_MS = 100;
let trafficEveryMs = 50;
let trafficDueAt = 0;

const TYPE_SHORT: Record<DeviceType, string> = {
  pc: "PC",
  server: "SRV",
  switch: "SW",
  router: "R",
  firewall: "FW",
  internet: "NET",
  "dns-server": "DNS",
  "dhcp-server": "DHCP",
  "ntp-server": "NTP",
};

export function nextName(network: NetworkState, type: DeviceType): string {
  const used = new Set(Object.values(network.devices).map((d) => d.name));
  let n = Object.values(network.devices).filter((d) => d.type === type).length + 1;
  while (used.has(`${TYPE_SHORT[type]}${n}`)) n++;
  return `${TYPE_SHORT[type]}${n}`;
}

/** A place next to the other devices where a new one covers none of them. */
function freeSpot(devices: Device[], ports = 1): { x: number; y: number } {
  if (!devices.length) return { x: 120, y: 120 };
  const width = Math.max(150, ports * 13 + 16);
  const [left, top] = [Math.min(...devices.map((d) => d.ui.x)), Math.min(...devices.map((d) => d.ui.y))];
  const right = Math.max(left + 800, ...devices.map((d) => d.ui.x));
  for (let y = top; ; y += 140)
    for (let x = left; x <= right; x += 200)
      if (devices.every((d) => x + width + 20 < d.ui.x || x > d.ui.x + nodeWidth(d) + 20 || Math.abs(y - d.ui.y) > 100)) return { x, y };
}

export interface ActiveMission {
  id: string;
  startedAtMs: number;
  /** Objective id → when it was met (missions latch; troubleshooting tracks the live state). */
  done: Record<string, number>;
  /** Objective id → number of hints revealed. */
  hints: Record<string, number>;
  solutionShown: boolean;
  solvedAtMs?: number;
}

const PROGRESS_KEY = "sonic-sim.missions.v1";
function loadProgress(): Record<string, number> {
  try {
    return typeof localStorage === "undefined" ? {} : JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? "{}");
  } catch {
    return {};
  }
}
function saveProgress(p: Record<string, number>): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(PROGRESS_KEY, JSON.stringify(p));
  } catch {
    /* private window / blocked storage: progress stays in memory */
  }
}

/**
 * Everything that belongs to ONE lab. Every way of opening a lab (new, import, saved
 * session) starts from this, so nothing can leak from the lab that was open before.
 */
const freshLab = () => ({
  network: { devices: {}, connections: [] } as NetworkState,
  labName: "Untitled Lab",
  events: [],
  captures: [],
  controlEvents: [],
  terminals: {},
  terminalHistory: {},
  cliMode: {},
  liveCaptures: {},
  configChanges: [],
  sflowErrors: {},
  traffic: null,
  mission: null,
  deviceViewId: null,
  sceneOrder: [],
  selectedDeviceId: undefined,
  selectedEventId: undefined,
  selectedConnectionId: undefined,
  selectedInterfaceId: undefined,
  packetAnim: { index: -1, speed: 1, run: 0 },
  deviceSeq: 1,
  past: [],
  future: [],
  currentSessionId: newSessionId(),
  inCloud: false,
  access: "private" as Access,
  lastSavedAt: null,
  cloudSyncStatus: "idle" as const,
  cloudError: null,
});

/**
 * What the user made, without what the simulation keeps changing by itself (counters,
 * ARP/MAC ages, protocol timers). Autosave writes only when this differs from the last save.
 */
let savedKey = "";
export function userStateKey(s: Pick<LabState, "network" | "labName" | "terminalHistory" | "configChanges">): string {
  return JSON.stringify([
    s.labName,
    s.terminalHistory,
    s.configChanges.length,
    s.network.connections,
    Object.values(s.network.devices).map((d) => [d.id, d.name, d.ui, d.state, d.config.defaultGateway, d.config.vlans, d.interfaces.map((i) => [i.name, i.mac, i.adminState, i.ipv4, i.ipv6, i.vlan, i.speed])]),
  ]);
}
export const hasUnsavedChanges = (s: LabState) => userStateKey(s) !== savedKey;

/** First free number for the next `dev<N>` id. */
const nextDeviceSeq = (devices: Record<string, Device>) => 1 + Object.keys(devices).reduce((m, id) => Math.max(m, Number(/\d+/.exec(id)?.[0]) || 0), 0);

const MAX_SCROLLBACK = 5000;
const MAX_HISTORY = 1000;
const MAX_UNDO = 50;

export const useLabStore = create<LabState>((set, get) => {
  const summary = (n: number) => [
    { text: "", kind: "output" as const },
    { text: `${n} packet${n === 1 ? "" : "s"} captured`, kind: "output" as const, lineKind: "muted" as LineKind },
    { text: `${n} packet${n === 1 ? "" : "s"} received by filter`, kind: "output" as const, lineKind: "muted" as LineKind },
    { text: "0 packets dropped by kernel", kind: "output" as const, lineKind: "muted" as LineKind },
  ];

  /**
   * The LabApi handed to registered labs (lib/labs) and troubleshooting faults
   * (lib/missions). `silent`: faults break the lab without echoing anything into
   * the terminals — the learner must find the cause.
   */
  const labApi = (silent = false): LabApi => ({
    newLab: () => get().newLab(),
    addDevice: (type, pos, ports) => get().addDevice(type, pos, ports),
    setInterfaceIp: (d, i, a, p) => get().setInterfaceIp(d, i, a, p),
    setDefaultGateway: (d, gw) => get().setDefaultGateway(d, gw),
    connect: (a, ai, b, bi) => void get().connect(a, ai, b, bi),
    setAccessVlan: (d, i, v) => get().setAccessVlan(d, i, v),
    rename: (d, n) => void get().renameDevice(d, n),
    deviceId: (name) => Object.values(get().network.devices).find((d) => d.name === name)?.id ?? "",
    setPortSpeed: (d, mbps) => {
      const next = structuredClone(get().network);
      for (const p of next.devices[d]?.interfaces ?? []) if (!p.management && !p.logical) p.speed = mbps;
      set({ network: next });
    },
    startCollector: (d) => get().setCollector(d, true, 6343),
    setDhcpPool: (d, pool) => {
      const next = structuredClone(get().network);
      next.devices[d].config.features = { ...next.devices[d].config.features, dhcpServer: { ...pool, leases: {} } };
      set({ network: next });
    },
    runCliScript: (d, lines) => void get().runCliScript(d, lines, { silent }),
    exec: (d, command) => {
      if (silent) return void get().execCommand(d, command);
      get().appendTerminal(d, [{ text: `# ${command}`, kind: "output", lineKind: "muted" }]);
      const r = get().execCommand(d, command);
      get().appendTerminal(d, r.output.map((o) => ({ text: o.text, kind: "output" as const, lineKind: o.kind })));
    },
    hint: (d, lines) => {
      if (silent) return;
      get().appendTerminal(
        d,
        lines.map((text, i) => ({ text, kind: "output" as const, lineKind: (i === 0 ? "heading" : "muted") as LineKind })),
      );
    },
    finish: (labName, selectedDeviceId) => set({ labName, selectedDeviceId }),
  });

  /** Built-in labs that are not in the lib/labs registry. */
  const loadBuiltinLab = (featureId: string): void => {
    // Print a short "what to try" guide into the selected device's terminal.
    const hint = (deviceId: string, lines: string[]) =>
      get().appendTerminal(
        deviceId,
        lines.map((text, i) => ({
          text,
          kind: "output" as const,
          lineKind: (i === 0 ? "heading" : "muted") as LineKind,
        })),
      );

    // Two routers back-to-back with a PC on each side — the base for L3 labs.
    const twoRouterCore = () => {
      get().newLab();
      const pc1 = get().addDevice("pc", { x: 60, y: 140 });
      const r1 = get().addDevice("router", { x: 320, y: 140 }, 2);
      const r2 = get().addDevice("router", { x: 580, y: 140 }, 2);
      const pc2 = get().addDevice("pc", { x: 840, y: 140 });
      get().setInterfaceIp(pc1, `${pc1}-if0`, "10.1.1.10", 24);
      get().setDefaultGateway(pc1, "10.1.1.1");
      get().setInterfaceIp(r1, `${r1}-if0`, "10.1.1.1", 24);
      get().setInterfaceIp(r1, `${r1}-if1`, "10.0.0.1", 30);
      get().setInterfaceIp(r2, `${r2}-if0`, "10.0.0.2", 30);
      get().setInterfaceIp(r2, `${r2}-if1`, "10.2.2.1", 24);
      get().setInterfaceIp(pc2, `${pc2}-if0`, "10.2.2.10", 24);
      get().setDefaultGateway(pc2, "10.2.2.1");
      get().connect(pc1, `${pc1}-if0`, r1, `${r1}-if0`);
      get().connect(r1, `${r1}-if1`, r2, `${r2}-if0`);
      get().connect(r2, `${r2}-if1`, pc2, `${pc2}-if0`);
      return { pc1, r1, r2, pc2 };
    };

    switch (featureId) {
      case "vlan":
        get().loadVlanLab();
        return;

      case "sflow": {
        // Mirrors the live SONiC-VS bench: H1/H2 on 25G Ethernet0/1 in VLAN 100,
        // collector on the out-of-band management network (eth0).
        get().newLab();
        const h1 = get().addDevice("pc", { x: 60, y: 60 });
        const h2 = get().addDevice("pc", { x: 60, y: 360 });
        const sw = get().addDevice("switch", { x: 380, y: 210 }, 4);
        const col = get().addDevice("server", { x: 640, y: 40 });
        const net = structuredClone(get().network);
        for (const p of net.devices[sw].interfaces) if (!p.management && !p.logical) p.speed = 25000;
        net.devices[col].name = "COLLECTOR";
        net.devices[col].config.hostname = "collector";
        set({ network: net });
        get().setInterfaceIp(h1, `${h1}-if0`, "192.168.100.11", 24);
        get().setInterfaceIp(h2, `${h2}-if0`, "192.168.100.12", 24);
        get().setInterfaceIp(sw, `${sw}-mgmt`, "192.168.200.204", 24);
        get().setInterfaceIp(col, `${col}-if0`, "192.168.200.16", 24);
        get().connect(h1, `${h1}-if0`, sw, `${sw}-if0`);
        get().connect(h2, `${h2}-if0`, sw, `${sw}-if1`);
        get().connect(col, `${col}-if0`, sw, `${sw}-mgmt`);
        get().setAccessVlan(sw, `${sw}-if0`, 100);
        get().setAccessVlan(sw, `${sw}-if1`, 100);
        get().setCollector(col, true, 6343);
        set({ labName: "sFlow: H1/H2 — SW (VLAN 100) — collector on eth0", selectedDeviceId: sw });
        hint(sw, [
          "sFlow lab — configure the agent, generate traffic, watch the collector",
          "1. configure terminal → sflow enable → sflow collector 192.168.200.16 6343",
          "   sflow polling-interval 5 → interface Ethernet 0 → sflow sampling-rate 256",
          "   (or Traffic → sFlow monitoring → 'Apply to switch')",
          "2. exit to bash and run: sudo tcpdump -i any -nn port 6343   (Ctrl+C stops)",
          "3. Traffic → Generator: H1 → 192.168.100.12, UDP, e.g. 2000 packets",
          "4. Traffic → sFlow monitoring: datagrams / FLOW / COUNTER samples decoded at COLLECTOR",
        ]);
        return;
      }

      case "staticroute": {
        const { r1 } = twoRouterCore();
        set({ labName: "Static Route Lab — two routers, no routing protocol", selectedDeviceId: r1 });
        hint(r1, ["Static-route lab: R1 ↔ R2 (no routing protocol yet).", "Add on R1:  config route add prefix 10.2.2.0/24 nexthop 10.0.0.2", "Add on R2:  config route add prefix 10.1.1.0/24 nexthop 10.0.0.1", "Then ping 10.2.2.10 from PC1."]);
        return;
      }

      case "ipvx": {
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 120, y: 140 });
        const sw1 = get().addDevice("switch", { x: 440, y: 260 }, 4);
        const pc2 = get().addDevice("pc", { x: 760, y: 140 });
        get().connect(pc1, `${pc1}-if0`, sw1, `${sw1}-if0`);
        get().connect(pc2, `${pc2}-if0`, sw1, `${sw1}-if1`);
        const next = structuredClone(get().network);
        next.devices[pc1].interfaces[0].ipv6 = [{ address: "2001:db8::1", prefix: 64 }];
        next.devices[pc2].interfaces[0].ipv6 = [{ address: "2001:db8::2", prefix: 64 }];
        rebuildConnectedRoutes6(next.devices[pc1]);
        rebuildConnectedRoutes6(next.devices[pc2]);
        set({ network: next, labName: "IPv6 Lab — 2001:db8::/64", selectedDeviceId: pc1 });
        hint(pc1, ["IPv6 lab: PC1 2001:db8::1, PC2 2001:db8::2.", "Try:  ping6 2001:db8::2", "      ip -6 neigh"]);
        return;
      }

      case "ntp": {
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 160, y: 160 });
        const ntp = get().addDevice("ntp-server", { x: 540, y: 160 });
        get().setInterfaceIp(pc1, `${pc1}-if0`, "192.168.100.100", 24);
        get().setInterfaceIp(ntp, `${ntp}-if0`, "192.168.100.10", 24);
        get().connect(pc1, `${pc1}-if0`, ntp, `${ntp}-if0`);
        set({ labName: "NTP Lab — client ↔ ntp-server", selectedDeviceId: pc1 });
        hint(pc1, ["NTP lab: client ↔ ntp-server (192.168.100.10).", "Try:  ntpdate 192.168.100.10"]);
        return;
      }

      case "ntp-upstream": {
        // NTP to a PUBLIC upstream reached over the network (routing), not cabled
        // to the switch — client → router → internet (answers any public IP).
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 60, y: 160 });
        const r1 = get().addDevice("router", { x: 340, y: 160 }, 2);
        const inet = get().addDevice("internet", { x: 640, y: 160 });
        get().setInterfaceIp(pc1, `${pc1}-if0`, "192.168.1.10", 24);
        get().setDefaultGateway(pc1, "192.168.1.1");
        get().setInterfaceIp(r1, `${r1}-if0`, "192.168.1.1", 24);
        get().setInterfaceIp(r1, `${r1}-if1`, "203.0.113.1", 30);
        get().setInterfaceIp(inet, `${inet}-if0`, "203.0.113.2", 30);
        get().connect(pc1, `${pc1}-if0`, r1, `${r1}-if0`);
        get().connect(r1, `${r1}-if1`, inet, `${inet}-if0`);
        const next = structuredClone(get().network);
        next.devices[r1].routingTable.push({ destination: "0.0.0.0", prefix: 0, nextHop: "203.0.113.2", interfaceId: `${r1}-if1`, type: "static", metric: 1 });
        next.devices[inet].routingTable.push({ destination: "0.0.0.0", prefix: 0, nextHop: "203.0.113.1", interfaceId: `${inet}-if0`, type: "static", metric: 1 });
        set({ network: next, labName: "NTP Upstream Lab — client → router → internet (public NTP)", selectedDeviceId: pc1 });
        hint(pc1, ["NTP over the network: the upstream is a PUBLIC IP reached via routing (not cabled to the switch).", "Try:  ntpdate 216.239.35.0    (answered by the internet upstream)", "      ping 8.8.8.8"]);
        return;
      }

      case "dns": {
        // Direct DNS: client resolves names via a dns-server on the subnet (A records).
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 160, y: 160 });
        const dns = get().addDevice("dns-server", { x: 540, y: 160 });
        get().setInterfaceIp(pc1, `${pc1}-if0`, "10.0.0.2", 24);
        get().setInterfaceIp(dns, `${dns}-if0`, "10.0.0.53", 24);
        get().connect(pc1, `${pc1}-if0`, dns, `${dns}-if0`);
        const next = structuredClone(get().network);
        next.devices[pc1].config.features = { dns: { nameservers: ["10.0.0.53"] } };
        next.devices[dns].config.features = { dnsRecords: { "server1.lab": "10.0.0.9", "www.lab": "10.0.0.80" } };
        set({ network: next, labName: "DNS Lab — client ↔ dns-server (A records)", selectedDeviceId: pc1 });
        hint(pc1, ["DNS lab: client resolves via dns-server 10.0.0.53.", "Try:  nslookup server1.lab   (→ 10.0.0.9)", "      nslookup www.lab       (→ 10.0.0.80)"]);
        return;
      }

      case "dns-upstream": {
        // Public DNS reached over the network (nameserver 8.8.8.8 via the internet).
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 60, y: 160 });
        const r1 = get().addDevice("router", { x: 340, y: 160 }, 2);
        const inet = get().addDevice("internet", { x: 640, y: 160 });
        get().setInterfaceIp(pc1, `${pc1}-if0`, "192.168.1.10", 24);
        get().setDefaultGateway(pc1, "192.168.1.1");
        get().setInterfaceIp(r1, `${r1}-if0`, "192.168.1.1", 24);
        get().setInterfaceIp(r1, `${r1}-if1`, "203.0.113.1", 30);
        get().setInterfaceIp(inet, `${inet}-if0`, "203.0.113.2", 30);
        get().connect(pc1, `${pc1}-if0`, r1, `${r1}-if0`);
        get().connect(r1, `${r1}-if1`, inet, `${inet}-if0`);
        const next = structuredClone(get().network);
        next.devices[pc1].config.features = { dns: { nameservers: ["8.8.8.8"] } };
        next.devices[r1].routingTable.push({ destination: "0.0.0.0", prefix: 0, nextHop: "203.0.113.2", interfaceId: `${r1}-if1`, type: "static", metric: 1 });
        next.devices[inet].routingTable.push({ destination: "0.0.0.0", prefix: 0, nextHop: "203.0.113.1", interfaceId: `${inet}-if0`, type: "static", metric: 1 });
        set({ network: next, labName: "DNS Upstream Lab — client → router → internet (public DNS 8.8.8.8)", selectedDeviceId: pc1 });
        hint(pc1, ["Public DNS over the network (nameserver 8.8.8.8, reached via routing).", "Try:  nslookup google.com", "      ping google.com   (resolves via DNS, then pings via the internet)"]);
        return;
      }

      case "dhcp": {
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 160, y: 160 });
        const dh = get().addDevice("dhcp-server", { x: 540, y: 160 });
        // Client starts with NO IP (it learns one); the server owns the subnet.
        get().setInterfaceIp(dh, `${dh}-if0`, "192.168.100.1", 24);
        get().connect(pc1, `${pc1}-if0`, dh, `${dh}-if0`);
        set({ labName: "DHCP Lab — client ↔ dhcp-server", selectedDeviceId: pc1 });
        hint(pc1, ["DHCP lab: client ↔ dhcp-server (pool 192.168.100.0/24).", "Try:  dhclient        (request a lease)", "      ip addr        (see the leased address)"]);
        return;
      }

      case "dhcprelay": {
        // Cross-subnet DHCP: client (10.1.1.0/24) — relay router — dhcp-server (10.2.2.0/24).
        get().newLab();
        const pc1 = get().addDevice("pc", { x: 60, y: 160 });
        const r1 = get().addDevice("router", { x: 340, y: 160 }, 2);
        const dh = get().addDevice("dhcp-server", { x: 640, y: 160 });
        get().setDefaultGateway(pc1, "10.1.1.1"); // client learns its IP via DHCP
        get().setInterfaceIp(r1, `${r1}-if0`, "10.1.1.1", 24); // client-facing (relay/giaddr)
        get().setInterfaceIp(r1, `${r1}-if1`, "10.2.2.1", 24); // server-facing
        get().setInterfaceIp(dh, `${dh}-if0`, "10.2.2.10", 24);
        get().setDefaultGateway(dh, "10.2.2.1"); // server routes back to the client subnet via R1
        get().connect(pc1, `${pc1}-if0`, r1, `${r1}-if0`);
        get().connect(r1, `${r1}-if1`, dh, `${dh}-if0`);
        const next = structuredClone(get().network);
        // Relay: R1's client interface forwards DHCP to the server.
        next.devices[r1].config.features = { dhcpRelay: { [next.devices[r1].interfaces[0].name]: ["10.2.2.10"] } };
        // Server: a pool for the CLIENT subnet (selected by giaddr), gateway = relay.
        next.devices[dh].config.features = {
          dhcpServer: { gateway: "10.2.2.10", dns: "10.2.2.10", prefix: 24, leases: {}, pools: [{ subnet: "10.1.1.0", prefix: 24, gateway: "10.1.1.1", dns: "10.1.1.1", leases: {} }] },
        };
        set({ network: next, labName: "DHCP Relay Lab — client ↔ relay ↔ server (cross-subnet)", selectedDeviceId: pc1 });
        hint(pc1, ["DHCP relay lab: client — R1 (relay) — dhcp-server on another subnet.", "R1 relays via `ip dhcp-relay 10.2.2.10` on its client interface.", "Try:  dhclient    (client gets 10.1.1.100 from across the relay)"]);
        return;
      }
    }

    // Config-plane features: drop into a sandbox where the feature's SONiC
    // commands work. L3 features get a routing sandbox; everything else a switch.
    const feat = SONIC_FEATURES.find((f) => f.id === featureId);
    const label = feat?.label ?? featureId;
    if (feat?.group === "L3") {
      const { r1 } = twoRouterCore();
      set({ labName: `${label} Lab — routing sandbox`, selectedDeviceId: r1 });
      hint(r1, [`SONiC ${label} sandbox on R1 (10.1.1.1 ↔ R2 10.0.0.2).`, "Run `show` or `config` alone to list this device's SONiC sub-commands."]);
    } else {
      get().loadSample();
      const swId = Object.values(get().network.devices).find((d) => d.type === "switch")?.id;
      if (swId) {
        set({ labName: `${label} Lab — SONiC switch sandbox`, selectedDeviceId: swId });
        hint(swId, [`SONiC ${label} sandbox on the switch (sonic-cli).`, "Try:  configure terminal   then the feature's commands", "      show <feature>       to verify"]);
      }
    }
  };

  /**
   * A PC port was cabled without a manual address: run DHCP like the OS would. A real
   * exchange first (a dhcp-server / relay answers on the wire, and the packets animate);
   * if nobody answers, the built-in lab DHCP picks an address (lib/models/auto-dhcp.ts).
   */
  const autoDhcp = (deviceId: string, ifaceId: string): void => {
    const state = get();
    const draft = structuredClone(state.network);
    const sim = new Simulation(draft, { wallBase: Date.now() });
    const r = sim.runDhcp(deviceId, ifaceId);
    const dev = draft.devices[deviceId];
    const iface = dev?.interfaces.find((i) => i.id === ifaceId);
    if (!dev || !iface) return;
    const lines: string[] = [];
    if (r.success && r.assignedIp) {
      lines.push(`dhclient ${iface.name}: DHCPACK of ${r.assignedIp}/${r.prefix ?? "?"} — bound${r.gateway ? `, gateway ${r.gateway}` : ""}`);
    } else {
      const lease = autoLease(draft, deviceId, ifaceId);
      if (!lease.address) return;
      iface.ipv4 = [{ address: lease.address, prefix: lease.prefix }];
      if (lease.gateway) dev.config.defaultGateway = lease.gateway;
      rebuildConnectedRoutes(dev);
      const gw = lease.gatewayPort && draft.devices[lease.gatewayPort.deviceId];
      const gwIface = gw?.interfaces.find((i) => i.id === lease.gatewayPort!.ifaceId);
      if (gw && gwIface && lease.gateway) {
        gwIface.ipv4 = [{ address: lease.gateway, prefix: lease.prefix }];
        rebuildConnectedRoutes(gw);
        lines.push(`${gw.config.hostname} ${gwIface.name} had no address — it became this segment's gateway ${lease.gateway}/${lease.prefix}`);
      }
      const leases = ((dev.config.features ??= {}).dhclientLeases ??= {}) as Record<string, unknown>;
      leases[iface.name] = { address: lease.address, prefix: lease.prefix, server: "lab DHCP (simulated)", gateway: lease.gateway };
      lines.push(
        `dhclient ${iface.name}: no DHCP server answered — lab DHCP (simulated) assigned ${lease.address}/${lease.prefix}${lease.gateway ? `, gateway ${lease.gateway}` : " (no gateway on this segment)"}`,
      );
    }
    set({ network: draft, events: sim.events, captures: [...state.captures, ...sim.captures].slice(-CAPTURE_LIMIT) });
    feedCaptures(sim.captures);
    get().appendTerminal(deviceId, [
      { text: `# cable connected on ${iface.name} — requesting an address with DHCP (set one by hand to make it static)`, kind: "output", lineKind: "muted" },
      ...lines.map((text) => ({ text, kind: "output" as const })),
    ]);
  };

  /** A bare router port was cabled next to PCs that have no gateway: it becomes theirs. */
  const autoRouterGateway = (deviceId: string, ifaceId: string): void => {
    const draft = structuredClone(get().network);
    const r = autoGateway(draft, deviceId, ifaceId);
    const dev = draft.devices[deviceId];
    const iface = dev?.interfaces.find((i) => i.id === ifaceId);
    if (!r || !dev || !iface) return;
    iface.ipv4 = [{ address: r.address, prefix: r.prefix }];
    rebuildConnectedRoutes(dev);
    const pcs: string[] = [];
    for (const h of r.hosts) {
      const pc = draft.devices[h.deviceId];
      if (!pc || pc.config.defaultGateway || isStatic(pc, h.ifaceId)) continue;
      pc.config.defaultGateway = r.address;
      pcs.push(h.deviceId);
    }
    set({ network: draft });
    get().appendTerminal(deviceId, [{ text: `# cable connected on ${iface.name} — no address set, took ${r.address}/${r.prefix} as the gateway for the PCs on this segment`, kind: "output", lineKind: "muted" }]);
    for (const pc of pcs) get().appendTerminal(pc, [{ text: `default gateway is now ${r.address} (${dev.config.hostname} ${iface.name})`, kind: "output", lineKind: "muted" }]);
  };

  /** Stream newly recorded frames into every running tcpdump session. */
  const feedCaptures = (fresh: CaptureRecord[]) => {
    const sessions = get().liveCaptures;
    const ids = Object.keys(sessions);
    if (!ids.length || !fresh.length) return;
    const next = { ...sessions };
    for (const id of ids) {
      const sess = { ...next[id] };
      // the capture may have been started in another browser tab (lib/store/tab-sync.ts)
      if (!capturePredicates.has(id)) capturePredicates.set(id, compileFilter(sess.spec.filter));
      const pred = capturePredicates.get(id);
      const deviceId = deviceOfTerminal(id);
      const dev = get().network.devices[deviceId];
      if (!pred || !dev) continue;
      const out: { text: string; kind: "output" }[] = [];
      let done = false;
      for (const rec of fresh) {
        if (rec.deviceId !== deviceId) continue;
        if (sess.spec.interfaceIds && !sess.spec.interfaceIds.includes(rec.interfaceId)) continue;
        if (!cpuSees(rec, dev)) continue;
        if (!pred(rec.frame)) continue;
        for (const text of formatCaptureRecord(rec, dev, sess.spec)) out.push({ text, kind: "output" });
        sess.matched += 1;
        if (sess.spec.count && sess.matched >= sess.spec.count) {
          done = true;
          break;
        }
      }
      if (out.length) get().appendTerminal(id, out);
      if (done) {
        get().appendTerminal(id, summary(sess.matched));
        capturePredicates.delete(id);
        delete next[id];
      } else {
        next[id] = sess;
      }
    }
    set({ liveCaptures: next });
  };

  /** Run a wall-clock-stamped simulation on a draft and commit it. */
  const commitSim = <T,>(fn: (sim: Simulation, net: NetworkState) => T, timeline: boolean): T => {
    const state = get();
    const draft = clonePlain(state.network);
    const sim = new Simulation(draft, { wallBase: Date.now() });
    const value = fn(sim, draft);
    set({
      network: draft,
      captures: [...state.captures, ...sim.captures].slice(-CAPTURE_LIMIT),
      ...(timeline && sim.events.length
        ? { events: sim.events, selectedEventId: undefined }
        : {}),
    });
    feedCaptures(sim.captures);
    return value;
  };

  const stopTrafficTimer = () => {
    if (trafficTimer) clearTimeout(trafficTimer);
    trafficTimer = null;
  };

  const trafficTick = inBackground(() => {
    trafficTimer = null;
    const run = get().traffic;
    if (!run?.running) return;
    const { spec } = run;
    const remaining = spec.continuous ? Infinity : spec.count - run.sent - run.failed;
    if (remaining <= 0 || (spec.durationMs && Date.now() - run.startedAtMs >= spec.durationMs)) {
      set({ traffic: { ...run, running: false } });
      return;
    }
    // Short intervals are simulated as batches, one per `trafficEveryMs` of wall time.
    const perTick = spec.intervalMs >= trafficEveryMs ? 1 : spec.intervalMs === 0 ? TRAFFIC_BATCH_MAX : Math.round(trafficEveryMs / spec.intervalMs);
    const batch = Math.min(TRAFFIC_BATCH_MAX, remaining, Math.max(1, perTick));
    const began = Date.now();
    let sent = 0;
    let failed = 0;
    let lastFailure = run.lastFailure;
    const drops = { ...run.drops };
    commitSim((sim, net) => {
      const src = net.devices[spec.srcDeviceId];
      for (let k = 0; k < batch; k++) {
        if (k && Date.now() - began > TRAFFIC_BUDGET_MS) break; // a large lab sends fewer, and the count says so
        const r = src ? sendTrafficPacket(sim, src, spec, run.sent + run.failed + k + 1) : { ok: false, reason: "no-device" as const };
        if (r.ok) sent += 1;
        else {
          failed += 1;
          lastFailure = r.reason;
        }
      }
      for (const e of sim.events) {
        // a flood with no port to go out of is a loss too, though no counter calls it a drop
        if (e.type !== "FRAME_DROPPED" && e.type !== "ICMP_UNREACHABLE" && !(e.type === "FRAME_FLOODED" && / but no other ports in VLAN /.test(e.message))) continue;
        if (drops[e.message] !== undefined || Object.keys(drops).length < 8) drops[e.message] = (drops[e.message] ?? 0) + 1;
      }
    }, batch <= 5);
    const updated: TrafficRun = { ...run, sent: run.sent + sent, failed: run.failed + failed, lastFailure, drops };
    const finished = !spec.continuous && updated.sent + updated.failed >= spec.count;
    set({ traffic: { ...updated, running: !finished } });
    // Half of the time stays free for drawing and typing: a larger lab gets fewer, larger batches.
    const late = Math.max(0, began - trafficDueAt); // the page was still drawing the last batch
    trafficEveryMs = Math.min(1000, Math.max(50, spec.intervalMs, 2 * (Date.now() - began + late)));
    trafficDueAt = Date.now() + trafficEveryMs;
    if (!finished) trafficTimer = setTimeout(trafficTick, trafficEveryMs);
  });

  /** Call before a user change: the network as it was becomes an undo step. */
  let inTransaction = false;
  const remember = () => {
    if (!inTransaction) set({ past: [...get().past, get().network].slice(-MAX_UNDO), future: [] });
  };
  /** Store a configuration made outside the terminal, and list what it changed on the device. */
  const configured = (deviceId: string, what: string, next: NetworkState) => {
    const { network, configChanges } = get();
    const [was, is] = [network.devices[deviceId], next.devices[deviceId]];
    const changes = was && is ? diffConfig(projectConfig(was), projectConfig(is), { deviceId, deviceName: is.name, command: `${what}  (set in the inspector)`, ts: Date.now(), inConfigMode: false, output: [], db: configHome(is) }, nextConfigChangeId) : [];
    set({ network: next, configChanges: appendChanges(configChanges, changes, was, is) });
  };
  /** Open a ready-made lab: how it starts is not something to undo, to save or to list as a change. */
  const opened = (load: () => void) => {
    load();
    set({ past: [], future: [], configChanges: [] });
    savedKey = userStateKey(get());
  };
  /** Put an undo/redo snapshot back, with everything that refers to devices by id. */
  const restoreNetwork = (network: NetworkState) => {
    const s = get();
    const has = (id?: string | null) => !!id && !!network.devices[id];
    if (s.traffic?.running && !has(s.traffic.spec.srcDeviceId)) s.stopTraffic();
    set({
      network,
      selectedDeviceId: has(s.selectedDeviceId) ? s.selectedDeviceId : undefined,
      deviceViewId: has(s.deviceViewId) ? s.deviceViewId : null,
      deviceSeq: Math.max(s.deviceSeq, nextDeviceSeq(network.devices)),
    });
  };

  return {
  ...freshLab(),
  missionProgress: loadProgress(),
  canvasMode: "topology",
  mainMaximized: false,
  timelineSource: "commands",
  terminalFocusNonce: 0,
  lineSeq: 1,
  autoSave: true,

  undo() {
    const { past, future, network } = get();
    if (!past.length) return;
    set({ past: past.slice(0, -1), future: [network, ...future] });
    restoreNetwork(past[past.length - 1]);
  },
  redo() {
    const { past, future, network } = get();
    if (!future.length) return;
    set({ past: [...past, network], future: future.slice(1) });
    restoreNetwork(future[0]);
  },
  transact(fn) {
    remember();
    inTransaction = true;
    try {
      fn();
    } finally {
      inTransaction = false;
    }
  },
  clearConfigChanges() {
    set({ configChanges: [] });
  },

  selectDevice(id) {
    set({ selectedDeviceId: id, selectedConnectionId: undefined, ...(id !== get().selectedDeviceId ? { selectedInterfaceId: undefined } : {}) });
  },
  selectEvent(id) {
    set({ selectedEventId: id });
    const hop = id ? packetHops(get().events).findIndex((h) => h.id === id) : -1;
    if (hop >= 0) get().showPacketHop(hop); // the animation shows the packet that is being read about
  },
  selectConnection(id) {
    set({ selectedConnectionId: id, ...(id ? { selectedDeviceId: undefined, selectedInterfaceId: undefined } : {}) });
  },
  selectInterface(deviceId, interfaceId) {
    set({ selectedDeviceId: deviceId, selectedInterfaceId: interfaceId, selectedConnectionId: undefined });
  },

  addDevice(type, position, ports, sw) {
    remember();
    const { network, deviceSeq } = get();
    const id = `dev${deviceSeq}`;
    reserveMacsOf(Object.values(network.devices));
    const pos = position ?? freeSpot(Object.values(network.devices), ports);
    const device = createDevice({ id, type, name: sw?.name ?? nextName(network, type), x: pos.x, y: pos.y, ports });
    if (sw) {
      device.config.hwsku = sw.hwsku;
      device.interfaces.filter((i) => !i.management).forEach((i, n) => Object.assign(i, { name: `Ethernet${n * sw.portStep}`, speed: sw.speedMbps }));
    }
    // Give each switch a distinct out-of-band management IP: the smallest unused
    // host in 192.168.100.0/24 among the mgmt IPs already assigned to switches.
    const mgmt = device.interfaces.find((i) => i.management);
    if (mgmt) {
      const used = new Set<string>();
      for (const d of Object.values(network.devices)) {
        for (const i of d.interfaces) {
          if (i.management) i.ipv4.forEach((a) => used.add(a.address));
        }
      }
      let host = 1;
      while (used.has(`192.168.100.${host}`)) host++;
      mgmt.ipv4 = [{ address: `192.168.100.${host}`, prefix: 24 }];
      rebuildConnectedRoutes(device);
    }
    const next = structuredClone(network);
    next.devices[id] = device;
    set({ network: next, deviceSeq: deviceSeq + 1, selectedDeviceId: id, selectedConnectionId: undefined, selectedInterfaceId: undefined });
    return id;
  },

  removeDevice(id) {
    remember();
    const { network, terminals } = get();
    const next = structuredClone(network);
    // remove attached cables first
    next.connections = next.connections.filter((c) => {
      const touches = c.a.deviceId === id || c.b.deviceId === id;
      if (touches) {
        // clear the far-end cache
        const far = c.a.deviceId === id ? c.b : c.a;
        const dev = next.devices[far.deviceId];
        const iface = dev?.interfaces.find((i) => i.id === far.interfaceId);
        if (iface) {
          iface.connectedTo = undefined;
          iface.operState = "down";
          rebuildConnectedRoutes(dev);
          rebuildConnectedRoutes6(dev);
        }
      }
      return !touches;
    });
    delete next.devices[id];
    if (get().traffic?.spec.srcDeviceId === id) get().stopTraffic();
    for (const k of [...capturePredicates.keys()]) if (deviceOfTerminal(k) === id) capturePredicates.delete(k);
    const without = <T,>(rec: Record<string, T>) => Object.fromEntries(Object.entries(rec).filter(([k]) => deviceOfTerminal(k) !== id));
    set({
      network: next,
      terminals: without(terminals),
      terminalHistory: without(get().terminalHistory),
      liveCaptures: without(get().liveCaptures),
      cliMode: without(get().cliMode),
      deviceViewId: get().deviceViewId === id ? null : get().deviceViewId,
      selectedDeviceId: get().selectedDeviceId === id ? undefined : get().selectedDeviceId,
    });
  },

  renameDevice(id, raw) {
    const name = raw.trim();
    const { network } = get();
    if (!network.devices[id]) return { ok: false, error: "No such device" };
    if (!name) return { ok: false, error: "A device needs a name" };
    if (Object.values(network.devices).some((d) => d.id !== id && d.name === name)) return { ok: false, error: `The name ${name} is already in use` };
    remember();
    const next = structuredClone(network);
    next.devices[id].name = name;
    next.devices[id].config.hostname = name;
    set({ network: next });
    return { ok: true };
  },

  moveDevice(id, x, y) {
    const { network } = get();
    const dev = network.devices[id];
    if (!dev || (dev.ui.x === x && dev.ui.y === y)) return;
    remember();
    // only the position changes, so nothing else needs copying
    set({ network: { ...network, devices: { ...network.devices, [id]: { ...dev, ui: { x, y } } } } });
  },

  autoLayout() {
    const { network } = get();
    const pos = autoLayout(network);
    remember();
    set({ network: { ...network, devices: Object.fromEntries(Object.entries(network.devices).map(([id, d]) => [id, { ...d, ui: pos[id] ?? d.ui }])) } });
  },

  connect(aDeviceId, aIfaceId, bDeviceId, bIfaceId, opts) {
    const { network } = get();
    if (aDeviceId === bDeviceId && aIfaceId === bIfaceId) {
      return { ok: false, error: "Cannot connect an interface to itself" };
    }
    if (connectionFor(network, aDeviceId, aIfaceId)) {
      return { ok: false, error: "Source interface is already connected" };
    }
    if (connectionFor(network, bDeviceId, bIfaceId)) {
      return { ok: false, error: "Target interface is already connected" };
    }
    remember();
    const next = structuredClone(network);
    linkInterfaces(next, { deviceId: aDeviceId, interfaceId: aIfaceId }, { deviceId: bDeviceId, interfaceId: bIfaceId });
    // connected routes may change once a link comes up
    for (const dev of [next.devices[aDeviceId], next.devices[bDeviceId]]) if (dev) rebuildConnectedRoutes(dev);
    set({ network: next });
    if (opts?.autoDhcp) {
      for (const [d, i] of [[aDeviceId, aIfaceId], [bDeviceId, bIfaceId]]) {
        // re-read: the other end's DHCP may already have addressed this port
        const dev = get().network.devices[d];
        const iface = dev?.interfaces.find((x) => x.id === i);
        if (dev && iface && wantsAutoDhcp(dev, iface)) autoDhcp(d, i);
        else if (dev && iface && wantsAutoGateway(dev, iface)) autoRouterGateway(d, i);
      }
    }
    return { ok: true };
  },

  setCableColor(connectionId, color) {
    remember();
    const next = structuredClone(get().network);
    const c = next.connections.find((x) => x.id === connectionId);
    if (!c) return;
    if (color) c.color = color;
    else delete c.color;
    set({ network: next });
  },

  disconnect(connectionId) {
    remember();
    const next = structuredClone(get().network);
    unlinkConnection(next, connectionId);
    for (const dev of Object.values(next.devices)) rebuildConnectedRoutes(dev);
    set({ network: next });
  },

  setInterfaceIp(deviceId, ifaceId, address, prefix) {
    remember();
    const next = structuredClone(get().network);
    const iface = next.devices[deviceId]?.interfaces.find((i) => i.id === ifaceId);
    if (iface) {
      const d = next.devices[deviceId];
      const gw = d.config.defaultGateway;
      // Linux drops routes through a gateway that is no longer on the link.
      if (gw && iface.ipv4.some((a) => sameSubnet(a.address, gw, a.prefix)) && !sameSubnet(address, gw, prefix)) d.config.defaultGateway = undefined;
      iface.ipv4 = [{ address, prefix }]; // MVP: single primary address per interface
      markStatic(next.devices[deviceId], ifaceId); // set by hand: automatic DHCP leaves it alone
      rebuildConnectedRoutes(next.devices[deviceId]);
    }
    configured(deviceId, `address ${address}/${prefix}`, next);
  },

  clearInterfaceIp(deviceId, ifaceId, address) {
    remember();
    const next = structuredClone(get().network);
    const iface = next.devices[deviceId]?.interfaces.find((i) => i.id === ifaceId);
    if (iface) {
      iface.ipv4 = iface.ipv4.filter((a) => a.address !== address);
      rebuildConnectedRoutes(next.devices[deviceId]);
    }
    configured(deviceId, `remove address ${address}`, next);
  },

  setInterfaceMac(deviceId, ifaceId, mac) {
    if (!isValidMac(mac) || !isUnicast(mac)) {
      return { ok: false, error: "Must be a valid unicast MAC (e.g. 02:00:00:11:22:33)" };
    }
    const normalized = normalizeMac(mac);
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    const iface = dev?.interfaces.find((i) => i.id === ifaceId);
    if (!iface) {
      return { ok: false, error: "Interface not found" };
    }
    iface.mac = normalized;
    remember();
    configured(deviceId, `MAC address ${normalized}`, next);
    get().controlTick();
    return { ok: true };
  },

  setAdminState(deviceId, ifaceId, up) {
    remember();
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    const iface = dev?.interfaces.find((i) => i.id === ifaceId);
    if (iface) {
      iface.adminState = up ? "up" : "down";
      for (const id of refreshLink(next, deviceId, ifaceId)) rebuildConnectedRoutes(next.devices[id]);
    }
    configured(deviceId, up ? "port up" : "port down", next);
  },

  setDefaultGateway(deviceId, gateway) {
    remember();
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    if (dev) {
      dev.config.defaultGateway = gateway || undefined;
      rebuildConnectedRoutes(dev);
    }
    configured(deviceId, gateway ? `gateway ${gateway}` : "remove the gateway", next);
  },

  execCommand(term, input) {
    const deviceId = deviceOfTerminal(term);
    const state = get();
    const draft = structuredClone(state.network);
    const device = draft.devices[deviceId];
    if (!device) return { output: [], clear: false };

    const before = projectConfig(state.network.devices[deviceId]);
    const captures = [...state.captures];
    const fresh: CaptureRecord[] = [];
    const ctx: CommandContext = {
      device,
      network: draft,
      captures,
      runSim(fn) {
        const sim = new Simulation(draft, { wallBase: Date.now() });
        const value = fn(sim);
        captures.push(...sim.captures);
        fresh.push(...sim.captures);
        return { value, events: sim.events };
      },
    };

    // Route through sonic-cli when the device is in a modal CLI mode; otherwise
    // the plain bash/Click shell. `sonic-cli` at the bash prompt enters the CLI.
    // tcpdump is a Linux process: it always runs through the shell path so it
    // can stay attached to the terminal.
    const capture = /^(sudo\s+)?tcpdump\b/.test(input.trim());
    const stack = capture ? [] : cliModeFor(device, state.cliMode[term]);
    let output: OutputLine[];
    let clear = false;
    let events;
    let nextStack: CliStack | undefined = state.cliMode[term];
    let live: LiveCaptureSpec | undefined;
    let passwordPrompt: CommandResult["passwordPrompt"];

    if (stack.length === 0) {
      if (input.trim() === "sonic-cli") {
        const r = enterSonicCli();
        output = r.output;
        nextStack = r.stack;
      } else {
        const result = execute(input, ctx);
        output = result.output;
        clear = !!result.clear;
        events = result.events;
        live = result.liveCapture;
        passwordPrompt = result.passwordPrompt;
        nextStack = result.enter ?? nextStack;
      }
    } else {
      const r = runSonicCli(input, stack, ctx);
      output = r.output;
      clear = !!r.clear;
      events = r.events;
      nextStack = r.toBash ? [] : r.stack;
    }

    const changes = diffConfig(
      before,
      projectConfig(device),
      { deviceId, deviceName: device.name, command: input, ts: Date.now(), inConfigMode: stack.length > 1, output, db: configHome(device) },
      nextConfigChangeId,
    );

    if (changes.some((c) => c.kind !== "fail")) remember(); // a configuration command is an undo step
    // Side effects only — the shell renders the output itself (possibly streamed).
    set({
      configChanges: appendChanges(state.configChanges, changes, state.network.devices[deviceId], device, stack.length > 0),
      network: draft,
      captures: captures.slice(-CAPTURE_LIMIT),
      events: events ?? state.events,
      selectedEventId: events ? undefined : state.selectedEventId,
      cliMode: nextStack === undefined ? state.cliMode : { ...state.cliMode, [term]: nextStack },
    });
    feedCaptures(fresh);
    if (live) {
      capturePredicates.set(term, compileFilter(live.filter));
      set({ liveCaptures: { ...get().liveCaptures, [term]: { spec: live, matched: 0 } } });
    }

    return { output, clear, passwordPrompt };
  },

  runCliScript(deviceId, lines, opts) {
    const draft = structuredClone(get().network);
    const device = draft.devices[deviceId];
    if (!device) return [];
    const before = projectConfig(get().network.devices[deviceId]);
    const ctx: CommandContext = {
      device,
      network: draft,
      captures: [],
      runSim(fn) {
        const sim = new Simulation(draft, { wallBase: Date.now() });
        return { value: fn(sim), events: sim.events };
      },
    };
    const user = device.config.hostname.toLowerCase().replace(/\s+/g, "-");
    const transcript: { text: string; kind: "input" | "output"; lineKind?: LineKind }[] = [
      { text: "# applied from the GUI", kind: "output", lineKind: "muted" },
    ];
    const errors: OutputLine[] = [];
    let stack: CliStack = ["exec"];
    for (const l of lines) {
      transcript.push({ text: `${cliPrompt(stack, user)} ${l}`, kind: "input" });
      const r = runSonicCli(l, stack, ctx);
      for (const o of r.output) {
        transcript.push({ text: o.text, kind: "output", lineKind: o.kind });
        if (o.kind === "error") errors.push(o);
      }
      stack = r.toBash ? ["exec"] : r.stack;
    }
    const changes = diffConfig(before, projectConfig(device), { deviceId, deviceName: device.name, command: `${lines.join(" ; ")}  (applied from the GUI)`, ts: Date.now(), inConfigMode: true, output: errors, db: configHome(device) }, nextConfigChangeId);
    if (changes.some((c) => c.kind !== "fail")) remember();
    set({ network: draft, configChanges: appendChanges(get().configChanges, changes, get().network.devices[deviceId], device, true) });
    if (!opts?.silent) get().appendTerminal(deviceId, transcript);
    return errors;
  },

  stopLiveCapture(deviceId) {
    const sess = get().liveCaptures[deviceId];
    if (!sess) return;
    capturePredicates.delete(deviceId);
    const next = { ...get().liveCaptures };
    delete next[deviceId];
    set({ liveCaptures: next });
    get().appendTerminal(deviceId, summary(sess.matched));
  },

  startTraffic(spec) {
    const error = validateTrafficSpec(spec);
    if (error) return error;
    const src = get().network.devices[spec.srcDeviceId];
    if (!src) return "select a source host";
    if (isSwitch(src.type)) return "the source must be a host, not a switch";
    stopTrafficTimer();
    trafficEveryMs = 50;
    trafficDueAt = Date.now();
    set({ traffic: { spec, running: true, sent: 0, failed: 0, drops: {}, startedAtMs: Date.now() } });
    trafficTick();
    return null;
  },

  stopTraffic() {
    stopTrafficTimer();
    const run = get().traffic;
    if (run) set({ traffic: { ...run, running: false } });
  },

  sflowTick: inBackground(() => {
    const switches = Object.values(get().network.devices).filter(
      (d) => isSwitch(d.type) && ((d.config.features?.sflow as { enabled?: boolean } | undefined)?.enabled || d.config.features?.["sflow-agent"]),
    );
    if (!switches.length) return;
    // Dry-run on a throwaway copy first so idle seconds don't re-render the app.
    const probe = clonePlain(get().network);
    const probeSim = new Simulation(probe, { wallBase: Date.now() });
    const now = Date.now();
    let changed = false;
    for (const d of switches) {
      const before = JSON.stringify(d.config.features?.["sflow-agent"] ?? null);
      const r = sflowAgentTick(probeSim, probe.devices[d.id], now);
      if (r.datagrams || r.errors.length || JSON.stringify(probe.devices[d.id].config.features?.["sflow-agent"] ?? null) !== before) changed = true;
    }
    if (!changed) return;
    const errors: Record<string, string[]> = {};
    commitSim((sim, net) => {
      for (const d of switches) errors[d.id] = sflowAgentTick(sim, net.devices[d.id], now).errors;
    }, false);
    set({ sflowErrors: { ...get().sflowErrors, ...errors } });
  }),

  controlTick: inBackground(() => {
    const now = Date.now();
    const due = nextControlDue(get().network, now);
    if (due === undefined || due > now) return;
    const state = get();
    const draft = clonePlain(state.network);
    const sim = new Simulation(draft, { wallBase: now });
    const changed = runControlTick(sim, draft, now);
    if (!changed && sim.captures.length === 0) return;
    set({
      network: draft,
      captures: [...state.captures, ...sim.captures].slice(-CAPTURE_LIMIT),
      controlEvents: sim.events.length ? [...state.controlEvents, ...sim.events].slice(-600) : state.controlEvents,
    });
    feedCaptures(sim.captures);
  }),

  setTimelineSource(src) {
    set({ timelineSource: src });
  },

  setDataplaneMode(deviceId, mode) {
    remember();
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    if (!dev) return;
    (dev.config.features ??= {})["dataplane-mode"] = { mode };
    set({ network: next });
  },

  setCollector(deviceId, listening, port) {
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    if (!dev) return;
    if (listening) startCollector(dev, port);
    else stopCollector(dev);
    set({ network: next });
  },

  clearCollector(deviceId) {
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    if (!dev) return;
    resetCollector(dev);
    set({ network: next });
  },

  setAccessVlan(deviceId, ifaceId, vlan) {
    remember();
    const next = structuredClone(get().network);
    const dev = next.devices[deviceId];
    const iface = dev?.interfaces.find((i) => i.id === ifaceId);
    if (!dev || !iface) return;
    addVlan(dev, vlan);
    addMember(dev, vlan, iface.name, false);
    configured(deviceId, `access VLAN ${vlan}`, next);
  },

  appendTerminal(deviceId, entries) {
    if (entries.length === 0) return;
    const state = get();
    let seq = state.lineSeq;
    const prior = state.terminals[deviceId] ?? [];
    const lines: TerminalLine[] = entries.map((e) => ({
      id: `l${seq++}`,
      kind: e.kind,
      text: e.text,
      lineKind: e.lineKind,
    }));
    set({
      terminals: { ...state.terminals, [deviceId]: [...prior, ...lines].slice(-MAX_SCROLLBACK) },
      lineSeq: seq,
    });
  },

  clearScreen(deviceId) {
    const state = get();
    set({ terminals: { ...state.terminals, [deviceId]: [] } });
  },

  pushHistory(deviceId, command) {
    const state = get();
    const prior = state.terminalHistory[deviceId] ?? [];
    if (prior[prior.length - 1] === command) return; // skip consecutive dupes
    set({ terminalHistory: { ...state.terminalHistory, [deviceId]: [...prior, command].slice(-MAX_HISTORY) } });
  },

  openTerminal() {
    set({ terminalFocusNonce: get().terminalFocusNonce + 1 });
  },

  clearTimeline() {
    set({ events: [], selectedEventId: undefined });
  },

  newLab() {
    stopTrafficTimer();
    // Deterministic MACs per lab load: an empty lab restarts the factory counter
    // (addDevice keeps it past MACs of anything imported later).
    resetMacCounter(1);
    capturePredicates.clear();
    opened(() => set(freshLab()));
    getAppStorage().removeItem("sonic_simulator_active_session_id");
  },

  loadSample() {
    opened(() => {
      get().newLab();
      const pc1 = get().addDevice("pc", { x: 120, y: 120 });
      const sw1 = get().addDevice("switch", { x: 400, y: 260 }, 4);
      const pc2 = get().addDevice("pc", { x: 680, y: 120 });
      get().setInterfaceIp(pc1, `${pc1}-if0`, "192.168.100.100", 24);
      get().setInterfaceIp(pc2, `${pc2}-if0`, "192.168.100.101", 24);
      get().connect(pc1, `${pc1}-if0`, sw1, `${sw1}-if0`);
      get().connect(pc2, `${pc2}-if0`, sw1, `${sw1}-if1`);
      set({ labName: "PC1 — SW1 — PC2", selectedDeviceId: pc1 });
      get().appendTerminal(pc1, [
        { text: "Sample lab: PC1 (192.168.100.100) — SW1 — PC2 (192.168.100.101)", kind: "output", lineKind: "heading" },
        { text: "Try pinging the other PC:", kind: "output", lineKind: "muted" },
        { text: "  ping 192.168.100.101", kind: "output", lineKind: "normal" },
        { text: "Watch Events: ARP Request → Broadcast Flood → ARP Reply → ICMP Echo.", kind: "output", lineKind: "muted" },
      ]);
    });
  },

  loadVlanLab() {
    opened(() => {
      get().newLab();
      const pc1 = get().addDevice("pc", { x: 100, y: 80 });
      const pc2 = get().addDevice("pc", { x: 100, y: 240 });
      const pc3 = get().addDevice("pc", { x: 100, y: 400 });
      const sw1 = get().addDevice("switch", { x: 440, y: 240 }, 4);
      // Same IP subnet on purpose — VLANs, not IP, provide the isolation lesson.
      get().setInterfaceIp(pc1, `${pc1}-if0`, "10.0.0.1", 24);
      get().setInterfaceIp(pc2, `${pc2}-if0`, "10.0.0.2", 24);
      get().setInterfaceIp(pc3, `${pc3}-if0`, "10.0.0.3", 24);
      get().connect(pc1, `${pc1}-if0`, sw1, `${sw1}-if0`);
      get().connect(pc2, `${pc2}-if0`, sw1, `${sw1}-if1`);
      get().connect(pc3, `${pc3}-if0`, sw1, `${sw1}-if2`);
  
      // Configure VLANs on the switch (PC1/PC2 → VLAN10, PC3 → VLAN20).
      const next = structuredClone(get().network);
      const sw = next.devices[sw1];
      addVlan(sw, 10);
      addVlan(sw, 20);
      addMember(sw, 10, "Ethernet0", false);
      addMember(sw, 10, "Ethernet1", false);
      addMember(sw, 20, "Ethernet2", false);
      set({
        network: next,
        labName: "VLAN Lab — PC1/PC2 VLAN10, PC3 VLAN20",
        selectedDeviceId: sw1,
      });
    });
  },

  loadFeatureLab(featureId) {
    opened(() => {
      // Protocol labs registered in lib/labs/ take precedence.
      const registered = getLab(featureId);
      if (registered) {
        registered(labApi());
        return;
      }
      loadBuiltinLab(featureId);
    });
  },

  startMission(id) {
    const m = getMission(id);
    if (!m || !getLab(m.labId)) return;
    opened(() => {
      get().loadFeatureLab(m.labId);
      m.inject?.(labApi(true));
      set({ mission: { id, startedAtMs: Date.now(), done: {}, hints: {}, solutionShown: false } });
    });
    get().missionTick();
  },

  setCanvasMode(mode) {
    set({ canvasMode: mode });
  },

  setSceneOrder(ids) {
    set({ sceneOrder: ids });
  },

  startPacketAnim() {
    const a = get().packetAnim;
    set({ packetAnim: { ...a, index: 0, run: a.run + 1, paused: false } });
  },

  advancePacketAnim() {
    const a = get().packetAnim;
    set({ packetAnim: { ...a, index: a.index + 1 } });
  },

  showPacketHop(index) {
    const a = get().packetAnim;
    set({ packetAnim: { ...a, index: Math.max(0, index), run: a.run + 1, paused: true } });
  },

  setPacketPaused(paused) {
    set({ packetAnim: { ...get().packetAnim, paused } });
  },

  stopPacketAnim() {
    set({ packetAnim: { ...get().packetAnim, index: -1 } });
  },

  setPacketSpeed(speed) {
    set({ packetAnim: { ...get().packetAnim, speed } });
  },

  setMainMaximized(on) {
    set({ mainMaximized: on });
  },

  openDeviceView(deviceId) {
    set({ deviceViewId: deviceId, selectedDeviceId: deviceId, selectedConnectionId: undefined });
  },

  closeDeviceView() {
    set({ deviceViewId: null });
  },

  stopMission() {
    set({ mission: null });
  },

  revealHint(objectiveId) {
    const cur = get().mission;
    if (!cur) return;
    set({ mission: { ...cur, hints: { ...cur.hints, [objectiveId]: (cur.hints[objectiveId] ?? 0) + 1 } } });
  },

  showSolution() {
    const cur = get().mission;
    if (cur) set({ mission: { ...cur, solutionShown: true } });
  },

  missionTick: inBackground(() => {
    const cur = get().mission;
    const m = cur && getMission(cur.id);
    if (!cur || !m || cur.solvedAtMs) return;
    const s = get();
    const typed: Record<string, string[]> = {};
    for (const [id, lines] of Object.entries(s.terminals)) (typed[deviceOfTerminal(id)] ??= []).push(...lines.filter((l) => l.kind === "input").map((l) => l.text));
    const now = Date.now();
    const c = makeCheckCtx(s.network, typed, now);
    const done: Record<string, number> = m.kind === "mission" ? { ...cur.done } : {};
    for (const o of m.objectives) {
      if (done[o.id]) continue; // missions latch
      if (holds(o.check, c)) done[o.id] = cur.done[o.id] ?? now;
    }
    const solved = m.objectives.every((o) => done[o.id]);
    if (!solved && JSON.stringify(done) === JSON.stringify(cur.done)) return;
    set({ mission: { ...cur, done, ...(solved ? { solvedAtMs: now } : {}) } });
    if (solved) {
      const missionProgress = { ...get().missionProgress, [m.id]: get().missionProgress[m.id] ?? now };
      saveProgress(missionProgress);
      set({ missionProgress });
    }
  }),

  exportLab() {
    const { network, labName } = get();
    return JSON.stringify(
      {
        version: 1,
        name: labName,
        devices: Object.values(network.devices),
        connections: network.connections,
      },
      null,
      2,
    );
  },

  importLab(json) {
    const data = parseLabFile(json);
    if (!data) return false;
    get().newLab(); // a new, unsaved lab: the session that was open keeps its own content
    const devices = Object.fromEntries(data.devices.map((d) => [d.id, d]));
    upgradeDevices(devices);
    opened(() => set({ network: { devices, connections: data.connections }, labName: data.name, deviceSeq: nextDeviceSeq(devices) }));
    return true;
  },

  setCurrentSessionId(id) {
    set({ currentSessionId: id });
    if (id) getAppStorage().setItem("sonic_simulator_active_session_id", id);
    else getAppStorage().removeItem("sonic_simulator_active_session_id");
  },

  setAutoSave(enabled) {
    set({ autoSave: enabled });
  },

  async saveToCloud(name, opts) {
    const { currentSessionId, labName, network, terminals, terminalHistory, cliMode, selectedDeviceId, configChanges } = get();
    const key = userStateKey(get());
    set({ cloudSyncStatus: "saving", cloudError: null });
    try {
      const sessionName = name || labName || "SONiC Lab Session";
      const saved = await saveSession({
        id: currentSessionId || undefined,
        name: sessionName,
        network,
        terminals,
        terminalHistory,
        cliMode,
        selectedDeviceId,
        configChanges,
        access: opts?.access ?? get().access,
        browserOnly: opts?.browserOnly,
      });
      if (get().currentSessionId !== currentSessionId) return { ok: true, id: saved.id }; // another lab was opened meanwhile

      set({
        inCloud: get().inCloud || saved.storage === "cloud",
        access: saved.access ?? "private",
        currentSessionId: saved.id,
        labName: saved.name,
        cloudSyncStatus: saved.storage === "cloud" ? "synced" : "offline",
        lastSavedAt: saved.updatedAt,
        cloudError: saved.storageNote ?? null,
      });
      savedKey = key;

      getAppStorage().setItem("sonic_simulator_active_session_id", saved.id);

      return { ok: true, id: saved.id };
    } catch (err: any) {
      const msg = err?.message || "Failed to save session";
      set({ cloudSyncStatus: "error", cloudError: msg });
      return { ok: false, error: msg };
    }
  },

  async loadFromCloud(sessionId) {
    try {
      const session = await loadSession(sessionId);

      stopTrafficTimer();
      capturePredicates.clear();

      const devices = session.network.devices || {};
      upgradeDevices(devices);

      let selectedDeviceId = session.selectedDeviceId;
      if (!selectedDeviceId || !devices[selectedDeviceId]) {
        const firstSwitch = Object.values(devices).find((d) => isSwitch(d.type));
        selectedDeviceId = firstSwitch?.id || Object.keys(devices)[0];
      }

      set({
        ...freshLab(),
        currentSessionId: session.id,
        labName: session.name,
        network: session.network,
        terminals: session.terminals || {},
        terminalHistory: session.terminalHistory || {},
        cliMode: session.cliMode || {},
        configChanges: session.configChanges ?? [],
        selectedDeviceId,
        deviceSeq: nextDeviceSeq(devices),
        inCloud: session.storage !== "browser",
        access: session.access ?? "private",
        cloudSyncStatus: session.copied ? "idle" : session.storage === "browser" || session.storageNote ? "offline" : "synced",
        cloudError: session.storageNote ?? null,
        lastSavedAt: session.copied ? null : session.updatedAt,
      });
      savedKey = userStateKey(get());

      getAppStorage().setItem("sonic_simulator_active_session_id", session.id);

      return { ok: true, copied: session.copied };
    } catch (err: any) {
      // the lab that is open is still the open one, saved or not as it was
      return { ok: false, error: err?.message || "Failed to load session", reason: err instanceof LoadError ? err.reason : "failed" };
    }
  },

  async deleteFromCloud(sessionId) {
    try {
      const ok = await deleteSession(sessionId);
      if (get().currentSessionId === sessionId) {
        set({ currentSessionId: newSessionId(), inCloud: false, access: "private", cloudSyncStatus: "idle", lastSavedAt: null }); // the open lab stays, unsaved
        getAppStorage().removeItem("sonic_simulator_active_session_id");
      }
      return { ok };
    } catch (err: any) {
      return { ok: false, error: err?.message || "Failed to delete" };
    }
  },

  async restoreLastSession() {
    const activeId = getAppStorage().getItem("sonic_simulator_active_session_id");
    if (!activeId) return false;
    const res = await get().loadFromCloud(activeId);
    return res.ok;
  },
};
});
