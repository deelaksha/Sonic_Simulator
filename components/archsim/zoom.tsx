"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** viewBox-based zoom (wheel / buttons) and pan (drag) for an SVG. */
export function useZoomPan(initial: Box) {
  const [vb, setVb] = useState<Box>(initial);
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; vb: Box; scale: number } | null>(null);
  /** true if the last pointer gesture moved — lets components ignore the click that ends a pan */
  const moved = useRef(false);

  const key = `${initial.x},${initial.y},${initial.w},${initial.h}`;
  useEffect(() => {
    setVb(initial);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const toSvg = (cx: number, cy: number) => {
    const svg = svgRef.current;
    const ctm = svg?.getScreenCTM();
    if (!svg || !ctm) return { x: 0, y: 0 };
    const p = svg.createSVGPoint();
    p.x = cx;
    p.y = cy;
    const r = p.matrixTransform(ctm.inverse());
    return { x: r.x, y: r.y };
  };

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    setVb((b) => {
      const w = Math.min(initial.w * 2, Math.max(initial.w / 12, b.w * factor));
      const h = (b.h / b.w) * w;
      const c = cx === undefined || cy === undefined ? { x: b.x + b.w / 2, y: b.y + b.h / 2 } : toSvg(cx, cy);
      return { x: c.x - ((c.x - b.x) * w) / b.w, y: c.y - ((c.y - b.y) * h) / b.h, w, h };
    });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoomAt(e.deltaY > 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY);
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const handlers = {
    onPointerDown(e: React.PointerEvent) {
      const ctm = svgRef.current?.getScreenCTM();
      drag.current = { x: e.clientX, y: e.clientY, vb, scale: ctm?.a ?? 1 };
      moved.current = false;
    },
    onPointerMove(e: React.PointerEvent) {
      const d = drag.current;
      if (!d) return;
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!moved.current && Math.hypot(dx, dy) < 5) return;
      if (!moved.current) (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
      moved.current = true;
      setVb({ ...d.vb, x: d.vb.x - dx / d.scale, y: d.vb.y - dy / d.scale });
    },
    onPointerUp() {
      drag.current = null;
    },
    onPointerLeave() {
      drag.current = null;
    },
  };

  return { vb, svgRef, handlers, moved, zoomIn: () => zoomAt(1 / 1.25), zoomOut: () => zoomAt(1.25), fit: () => setVb(initial) };
}

export function ZoomControls({ zoomIn, zoomOut, fit, fullscreenTarget }: { zoomIn(): void; zoomOut(): void; fit(): void; fullscreenTarget: React.RefObject<HTMLElement> }) {
  const [fs, setFs] = useState(false);
  useEffect(() => {
    const on = () => setFs(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  const toggleFs = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else fullscreenTarget.current?.requestFullscreen?.();
  };
  const btn = "flex h-7 w-7 items-center justify-center rounded border border-edge bg-panel/90 text-xs text-[#c9d1d9] hover:border-accent-2 hover:text-accent-2";
  return (
    <div className="absolute right-2 top-2 z-20 flex flex-col gap-1">
      <button className={btn} onClick={zoomIn} title="Zoom in (or mouse wheel)" aria-label="Zoom in">
        ＋
      </button>
      <button className={btn} onClick={zoomOut} title="Zoom out" aria-label="Zoom out">
        －
      </button>
      <button className={btn} onClick={fit} title="Fit to view" aria-label="Fit to view">
        ⤢
      </button>
      <button className={btn} onClick={toggleFs} title={fs ? "Exit full screen" : "Full screen"} aria-label="Toggle full screen">
        {fs ? "⤡" : "⛶"}
      </button>
    </div>
  );
}
