"use client";
/** Small shared building blocks of the topology lab. */
import { Component, ReactNode, useCallback, useEffect, useRef, useState } from "react";

/** State remembered in this browser. */
export function useStored<T>(key: string, init: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(init);
  useEffect(() => {
    try {
      const s = localStorage.getItem(key);
      if (s !== null) setV(JSON.parse(s));
    } catch {}
  }, [key]);
  const set = useCallback(
    (x: T) => {
      setV(x);
      try {
        localStorage.setItem(key, JSON.stringify(x));
      } catch {}
    },
    [key],
  );
  return [v, set];
}

/** True while the window is at least `px` wide. */
export function useMinWidth(px: number): boolean {
  const [ok, setOk] = useState(true);
  useEffect(() => {
    const m = window.matchMedia(`(min-width: ${px}px)`);
    const on = () => setOk(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [px]);
  return ok;
}

/** Close on Escape (unless something inside already used the key). */
export function useEscape(onClose: () => void, active = true) {
  const cb = useRef(onClose);
  cb.current = onClose;
  useEffect(() => {
    if (!active) return;
    const on = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && cb.current();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [active]);
}

/** Drag bar between two panels. Arrow keys work too. `sign` = 1 when dragging right / down makes the panel larger. */
export function Resizer({ axis, size, sign, min, max, onChange, label, className }: { axis: "x" | "y"; size: number; sign: 1 | -1; min: number; max(): number; onChange(px: number): void; label: string; className: string }) {
  const clamp = (n: number) => Math.round(Math.min(Math.max(min, max()), Math.max(min, n)));
  const start = (e: React.PointerEvent) => {
    e.preventDefault();
    const from = axis === "x" ? e.clientX : e.clientY;
    const move = (ev: PointerEvent) => onChange(clamp(size + sign * ((axis === "x" ? ev.clientX : ev.clientY) - from)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.style.cursor = document.body.style.userSelect = "";
    };
    document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-valuenow={size}
      title={`${label} (drag, or arrow keys)`}
      onPointerDown={start}
      onKeyDown={(e) => {
        const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        if (!d) return;
        e.preventDefault();
        onChange(clamp(size + sign * d * 24));
      }}
      className={`z-30 shrink-0 touch-none transition-colors hover:bg-accent-2/50 ${axis === "x" ? "cursor-col-resize" : "cursor-row-resize"} ${className}`}
    />
  );
}

export function IconButton({ label, onClick, active, disabled, children, className = "" }: { label: string; onClick?(): void; active?: boolean; disabled?: boolean; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${active ? "bg-accent-2/15 text-accent-2" : "text-muted hover:bg-panel-3 hover:text-fg"} ${className}`}
    >
      {children}
    </button>
  );
}

export function TabBar<T extends string>({ tabs, value, onChange, label, right }: { tabs: { id: NoInfer<T>; label: string; icon?: ReactNode; badge?: number }[]; value: T; onChange(t: T): void; label: string; right?: ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-stretch border-b border-edge bg-panel">
      <div role="tablist" aria-label={label} className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={value === t.id}
            onClick={() => onChange(t.id)}
            className={`flex shrink-0 items-center gap-1.5 border-b-2 px-3 text-xs font-medium transition-colors ${value === t.id ? "border-accent-2 text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {t.icon}
            {t.label}
            {!!t.badge && <span className="rounded-full bg-panel-3 px-1.5 text-[10px] text-fg2">{t.badge}</span>}
          </button>
        ))}
      </div>
      {right && <div className="flex shrink-0 items-center gap-1 px-2">{right}</div>}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full min-h-[8rem] flex-col items-center justify-center gap-1.5 p-4 text-center">
      {icon && <div className="text-faint">{icon}</div>}
      <div className="text-sm font-medium text-fg2">{title}</div>
      {children && <div className="max-w-sm text-xs leading-relaxed text-muted">{children}</div>}
    </div>
  );
}

/** A crash in one panel must not take the lab down. */
export class Boundary extends Component<{ name: string; children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <Empty title={`${this.props.name} stopped working`}>
        <p className="break-words font-mono text-[11px]">{this.state.error.message}</p>
        <p className="mt-1">Your lab is not affected.</p>
        <button className="btn mt-2 text-xs" onClick={() => this.setState({ error: undefined })}>
          Try again
        </button>
      </Empty>
    );
  }
}
