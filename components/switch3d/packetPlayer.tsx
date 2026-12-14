"use client";
/**
 * Packet animation shared by the topology canvas and the realistic scene: when a
 * command (ping, traceroute…) runs, its FRAME_SENT events are replayed hop by hop
 * (lib/switch3d/model.ts packetHops), one cable at a time, in the order sent.
 */
import { useEffect, useMemo, useRef } from "react";
import { Pause, Play, RotateCcw, ScanSearch, SkipBack, SkipForward } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { PacketHop, packetHops } from "@/lib/switch3d/model";

export interface PacketPlayer {
  hops: PacketHop[];
  hop?: PacketHop;
  index: number;
  hopMs: number;
  speed: number;
  setSpeed(v: number): void;
  replay(): void;
  /** Changes on every (re)play — key for restarting SVG animations. */
  run: number;
}

const HOP_MS = 650;

/**
 * The one clock for the packet animation (mount once, in the page): starts playback
 * when a command records new events and steps through its hops. Every view reads the
 * same store state, so Replay / speed in any view drive all of them in sync.
 */
export function PacketClock() {
  const events = useLabStore((s) => s.events);
  const { index, speed, paused } = useLabStore((s) => s.packetAnim);
  const start = useLabStore((s) => s.startPacketAnim);
  const advance = useLabStore((s) => s.advancePacketAnim);
  const stop = useLabStore((s) => s.stopPacketAnim);
  const count = useMemo(() => packetHops(events).length, [events]);
  const seen = useRef(events);
  useEffect(() => {
    if (events === seen.current) return;
    seen.current = events;
    if (count) start();
    else stop();
  }, [events, count, start, stop]);
  useEffect(() => {
    if (paused || index < 0 || index >= count) return;
    const t = setTimeout(advance, HOP_MS / speed);
    return () => clearTimeout(t);
  }, [index, count, speed, paused, advance]);
  return null;
}

/** Read the shared packet animation (see PacketClock). */
export function usePacketPlayer(): PacketPlayer {
  const events = useLabStore((s) => s.events);
  const hops = useMemo(() => packetHops(events), [events]);
  const { index, speed, run } = useLabStore((s) => s.packetAnim);
  const setSpeed = useLabStore((s) => s.setPacketSpeed);
  const replay = useLabStore((s) => s.startPacketAnim);
  return { hops, hop: index >= 0 ? hops[index] : undefined, index, hopMs: HOP_MS / speed, speed, setSpeed, replay, run };
}

const btn = "flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-panel-3 hover:text-fg disabled:opacity-35";

/** The one set of playback controls: hop shown, step, pause, replay, speed, trace. Same state in every view. */
export function PacketToolbar({ p, extra }: { p: PacketPlayer; extra?: React.ReactNode }) {
  const paused = useLabStore((s) => !!s.packetAnim.paused);
  const show = useLabStore((s) => s.showPacketHop);
  const setPaused = useLabStore((s) => s.setPacketPaused);
  const selectEvent = useLabStore((s) => s.selectEvent);
  const done = p.index < 0 || p.index >= p.hops.length;
  const at = done ? p.hops.length : p.index;
  const shown = p.hop ?? (done ? p.hops[p.hops.length - 1] : undefined);
  if (!p.hops.length) return extra ? <div className="flex h-8 items-center gap-1 rounded-md border border-edge bg-panel/95 px-1.5 text-[11px] shadow">{extra}</div> : null;
  return (
    <div className="flex h-8 max-w-full items-center gap-1 rounded-md border border-edge bg-panel/95 px-1.5 text-[11px] shadow" role="group" aria-label="Packet playback">
      <button className={btn} onClick={() => show(at - 1)} disabled={at <= 0} title="Previous hop" aria-label="Previous hop">
        <SkipBack size={13} />
      </button>
      {done ? (
        <button className={btn} onClick={p.replay} title="Replay the last command" aria-label="Replay">
          <RotateCcw size={13} />
        </button>
      ) : paused ? (
        <button className={btn} onClick={() => setPaused(false)} title="Resume" aria-label="Resume">
          <Play size={13} />
        </button>
      ) : (
        <button className={btn} onClick={() => setPaused(true)} title="Pause" aria-label="Pause">
          <Pause size={13} />
        </button>
      )}
      <button className={btn} onClick={() => show(at + 1)} disabled={at >= p.hops.length - 1} title="Next hop" aria-label="Next hop">
        <SkipForward size={13} />
      </button>
      <span className="shrink-0 tabular-nums text-muted">
        {Math.min(at + 1, p.hops.length)}/{p.hops.length}
      </span>
      {p.hop && (
        <>
          <span className="shrink-0 whitespace-nowrap rounded px-1.5 font-semibold text-black" style={{ background: p.hop.color }}>
            {p.hop.label}
          </span>
          <span className="hidden min-w-0 max-w-[340px] truncate text-fg2 xl:inline" title={p.hop.text}>
            {p.hop.text}
          </span>
        </>
      )}
      <select value={p.speed} onChange={(e) => p.setSpeed(Number(e.target.value))} className="rounded border border-edge bg-panel-2 px-0.5 py-0.5 text-[11px] text-fg2" aria-label="Animation speed" title="Animation speed">
        {[0.25, 0.5, 1, 2, 4].map((v) => (
          <option key={v} value={v}>
            {v}×
          </option>
        ))}
      </select>
      {shown && (
        <button className={btn} onClick={() => selectEvent(shown.id)} title="Trace this packet: headers, lookups and bytes at every device" aria-label="Trace this packet">
          <ScanSearch size={13} />
        </button>
      )}
      {extra}
    </div>
  );
}

/** The moving labelled packet on an SVG path (forward = from the path's start). */
export function PacketOnPath({ hop, path, forward, ms, animKey }: { hop: PacketHop; path: string; forward: boolean; ms: number; animKey: string }) {
  return (
    <>
    <path key={`glow-${animKey}`} d={path} fill="none" stroke={hop.color} strokeWidth={5} strokeLinecap="round" opacity={0.35} pointerEvents="none" />
    <g key={animKey} style={{ filter: `drop-shadow(0 0 5px ${hop.color})` }} pointerEvents="none">
      <animateMotion dur={`${ms}ms`} fill="freeze" path={path} keyPoints={forward ? "0;1" : "1;0"} keyTimes="0;1" calcMode="spline" keySplines="0.45 0 0.55 1" />
      <rect x={-34} y={-10} width={68} height={20} rx={5} fill={hop.color} stroke="#fff" strokeOpacity={0.7} />
      <text textAnchor="middle" y={4} fontSize="9.5" fontFamily="ui-monospace, monospace" fontWeight={700} fill="#06090d">
        {hop.label}
      </text>
    </g>
    </>
  );
}
