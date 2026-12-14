/**
 * One lab open in several browser tabs is one lab: the same devices, terminals, running
 * captures and traffic everywhere. Tabs showing the same session ID share a BroadcastChannel
 * and send each other the parts of the state that changed.
 *
 *  - One tab (the holder of a Web Lock) is the leader: only it runs the wall-clock protocol
 *    timers and autosave, so nothing happens twice. When it closes, another takes over.
 *  - Versions order the updates: something the user did always beats a background tick made
 *    at the same moment. A tab that loses such a race gets the full state again.
 *  - What you look at (selected device, view) stays per tab.
 */
import type { StoreApi } from "zustand";
import { idCounters, raiseIds } from "../engine/ids";
import type { CaptureRecord } from "../engine";
import { background, CAPTURE_LIMIT, useLabStore } from "./lab-store";

const SHARED = ["network", "labName", "terminals", "terminalHistory", "cliMode", "liveCaptures", "traffic", "events", "controlEvents", "configChanges", "mission", "lineSeq", "deviceSeq", "inCloud", "access", "cloudSyncStatus", "cloudError", "lastSavedAt"] as const;
type Shared = (typeof SHARED)[number];
type State = ReturnType<typeof useLabStore.getState>;
/** [user changes, background ticks, tab] compared in that order. */
type Version = [number, number, string];

type Msg =
  | { t: "hello"; from: string }
  | { t: "bye"; from: string }
  | { t: "play"; from: string; anim: State["packetAnim"] }
  | { t: "state"; from: string; v: Version; full: boolean; user: boolean; ids: [number, number]; set: Partial<Pick<State, Shared>>; terminals?: State["terminals"]; captures: { from: "start" | "end"; add: CaptureRecord[] } };

const newer = (a: Version, b: Version) => (a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]);
/** Ticks are grouped; what the user does is sent at once. */
const TICK_SEND_MS = 150;

export class TabSync {
  leader = false;
  /** Other tabs that answered since this one joined. */
  peers = new Set<string>();
  private tab = Math.random().toString(36).slice(2);
  private ch: BroadcastChannel;
  private v: Version;
  private sent: State;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private applying = false;
  private closed = false;
  private stopLeading: (() => void) | null = null;
  private off: () => void;

  constructor(
    readonly sessionId: string,
    private store: Pick<StoreApi<State>, "getState" | "setState" | "subscribe"> = useLabStore,
    private onChange: () => void = () => {},
  ) {
    this.v = [-1, 0, this.tab]; // knows nothing yet: whatever another tab has is newer
    this.sent = store.getState();
    this.ch = new BroadcastChannel(`sonic-lab:${sessionId}`);
    this.ch.onmessage = (e: MessageEvent<Msg>) => this.receive(e.data);
    this.off = store.subscribe(() => this.changed());
    this.ch.postMessage({ t: "hello", from: this.tab } satisfies Msg);
    this.lead();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.visible);
      window.addEventListener("pagehide", this.bye);
    }
  }

  private bye = () => this.ch.postMessage({ t: "bye", from: this.tab } satisfies Msg);

  private lead(steal = false): void {
    if (typeof navigator === "undefined" || !navigator.locks) {
      this.leader = true; // no Web Locks (plain http): every tab runs its timers
      return;
    }
    const abort = new AbortController();
    if (!steal) this.stopLeading = () => abort.abort();
    navigator.locks
      .request(`sonic-lab:${this.sessionId}`, steal ? { steal: true } : { signal: abort.signal }, () => {
        if (this.closed) return;
        this.leader = true;
        return new Promise<void>((release) => (this.stopLeading = release));
      })
      .catch(() => {
        // The tab moved to another lab, or the tab the user looks at took the timers: wait in line again.
        const taken = this.leader && !this.closed;
        this.leader = false;
        if (taken) this.lead();
      });
  }

  /** Browsers slow down the timers of hidden tabs, so the tab being looked at runs them. */
  private visible = () => {
    if (document.visibilityState === "visible" && !this.leader) this.lead(true);
  };

  private changed(): void {
    if (this.applying) return;
    const s = this.store.getState();
    if (s.currentSessionId !== this.sessionId) return; // another lab was opened; the page reconnects
    // Play, pause, step and speed are the same in every tab. Each tab counts the hops itself.
    const [now, was] = [s.packetAnim, this.sent.packetAnim];
    if (now.run !== was.run || now.paused !== was.paused || now.speed !== was.speed) {
      this.sent = { ...this.sent, packetAnim: now };
      if (this.peers.size) this.ch.postMessage({ t: "play", from: this.tab, anim: now } satisfies Msg);
    }
    if (s.captures === this.sent.captures && !SHARED.some((k) => s[k] !== this.sent[k])) return;
    if (!background.active) {
      this.v = [this.v[0] + 1, this.v[1], this.tab];
      this.send(false, true);
    } else {
      this.timer ??= setTimeout(() => {
        this.v = [this.v[0], this.v[1] + 1, this.tab];
        this.send(false, false);
      }, TICK_SEND_MS);
    }
  }

  private send(full: boolean, user: boolean): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.store.getState();
    const set: Partial<Pick<State, Shared>> = {};
    for (const k of SHARED) if (k !== "terminals" && (full || s[k] !== this.sent[k])) (set as Record<string, unknown>)[k] = s[k];
    const terminals = Object.fromEntries(Object.entries(s.terminals).filter(([id, lines]) => full || this.sent.terminals[id] !== lines));
    // Captures only grow at the end (or start over), so only the new ones are sent.
    const last = this.sent.captures.at(-1);
    const known = full || !last ? -1 : s.captures.lastIndexOf(last);
    const captures = { from: known < 0 ? ("start" as const) : ("end" as const), add: s.captures.slice(known + 1) };
    this.sent = s;
    if (!this.peers.size) return; // nobody listens; a tab that joins later asks for everything
    this.ch.postMessage({ t: "state", from: this.tab, v: this.v, full, user, ids: idCounters(), set, terminals, captures } satisfies Msg);
  }

  private receive(m: Msg): void {
    if (m.t === "bye") {
      this.peers.delete(m.from);
      this.onChange();
      return;
    }
    if (!this.peers.has(m.from)) {
      this.peers.add(m.from);
      this.onChange();
    }
    if (m.t === "play") {
      const a = this.store.getState().packetAnim;
      if (a.index === m.anim.index && a.speed === m.anim.speed && !a.paused === !m.anim.paused) return; // both started the same command
      this.applying = true;
      try {
        this.store.setState({ packetAnim: { ...m.anim, run: a.run + 1 } });
      } finally {
        this.applying = false;
      }
      this.sent = { ...this.sent, packetAnim: this.store.getState().packetAnim };
      return;
    }
    if (m.t === "hello") {
      if (this.v[0] < 1) this.v = [1, this.v[1], this.tab];
      this.send(true, false);
      return;
    }
    if (!newer(m.v, this.v)) {
      // Both changed something at the same time and this tab wins: give the other one everything.
      if (m.v.join() !== this.v.join()) this.send(true, false);
      return;
    }
    const s = this.store.getState();
    if (s.currentSessionId !== this.sessionId) return;
    if (this.timer) clearTimeout(this.timer); // a tick made here meanwhile is older than this
    this.timer = null;
    this.v = m.v;
    raiseIds(m.ids);
    const gone = m.set.network && Object.keys(s.network.devices).some((id) => !m.set.network!.devices[id]);
    const has = (id?: string | null) => !m.set.network || (!!id && !!m.set.network.devices[id]);
    this.applying = true;
    try {
      this.store.setState({
        ...m.set,
        terminals: m.full ? m.terminals! : { ...s.terminals, ...m.terminals },
        ...(m.captures.from === "start" ? { captures: m.captures.add } : m.captures.add.length ? { captures: [...s.captures, ...m.captures.add].slice(-CAPTURE_LIMIT) } : {}),
        ...(m.user && m.set.network ? { past: [...s.past, s.network].slice(-50), future: [] } : {}),
        ...(m.set.events ? { selectedEventId: undefined } : {}),
        ...(gone ? { selectedDeviceId: has(s.selectedDeviceId) ? s.selectedDeviceId : undefined, deviceViewId: has(s.deviceViewId) ? s.deviceViewId : null } : {}),
      });
    } finally {
      this.applying = false;
    }
    this.sent = this.store.getState();
  }

  close(): void {
    this.closed = true;
    this.off();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visible);
      window.removeEventListener("pagehide", this.bye);
    }
    this.bye();
    if (this.timer) clearTimeout(this.timer);
    this.stopLeading?.();
    this.ch.close();
  }
}
