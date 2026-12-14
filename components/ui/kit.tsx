"use client";
/** Small shared building blocks of the topology lab. */
import { Component, ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, X } from "lucide-react";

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

const escapes: object[] = [];
/** Close on Escape (unless something inside already used the key). Of several open things, only the newest closes. */
export function useEscape(onClose: () => void, active = true) {
  const cb = useRef(onClose);
  cb.current = onClose;
  useEffect(() => {
    if (!active) return;
    const me = {};
    escapes.push(me);
    const on = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || escapes[escapes.length - 1] !== me) return;
      e.preventDefault(); // one key press closes one thing
      cb.current();
    };
    window.addEventListener("keydown", on);
    return () => {
      window.removeEventListener("keydown", on);
      escapes.splice(escapes.indexOf(me), 1);
    };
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
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Not scrollIntoView: that would also move the page.
    const [box, tab] = [list.current!, list.current!.querySelector<HTMLElement>("[aria-selected=true]")];
    if (tab) box.scrollLeft = Math.max(tab.offsetLeft - box.offsetLeft + tab.offsetWidth - box.clientWidth, Math.min(box.scrollLeft, tab.offsetLeft - box.offsetLeft));
  }, [value]);
  return (
    <div className="flex h-9 shrink-0 items-stretch border-b border-edge bg-panel">
      <div ref={list} role="tablist" aria-label={label} className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={value === t.id}
            onClick={() => onChange(t.id)}
            className={`flex shrink-0 items-center gap-1.5 border-b-2 px-2 text-xs font-medium transition-colors ${value === t.id ? "border-accent-2 text-fg" : "border-transparent text-muted hover:text-fg"}`}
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

// ------------------------------------------------------------------- menus

/** `null` is a dividing line. */
export type MenuItem = { label: string; icon?: ReactNode; keys?: string; run(): void; disabled?: boolean; danger?: boolean; checked?: boolean } | null;

/** A list of commands at a place on the screen: menu bar menus and right-click menus. */
export function MenuList({ items, x, y, onClose, label }: { items: MenuItem[]; x: number; y: number; onClose(): void; label: string }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [at, setAt] = useState({ x, y });
  useLayoutEffect(() => {
    const r = box.current!.getBoundingClientRect();
    setAt({ x: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) });
  }, [x, y]);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const me = box.current!;
    me.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled)")?.focus();
    const outside = (e: PointerEvent) => !me.contains(e.target as Element) && !(e.target as Element).closest?.("[data-menu-bar]") && close.current();
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      if (me.contains(document.activeElement)) before?.focus();
    };
  }, []);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") return e.preventDefault(), e.stopPropagation(), onClose();
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!d) return;
    e.preventDefault();
    const all = [...box.current!.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)")];
    all[(all.indexOf(document.activeElement as HTMLElement) + d + all.length) % all.length]?.focus();
  };
  return (
    <div ref={box} role="menu" aria-label={label} onKeyDown={onKeyDown} style={{ left: at.x, top: at.y }} className="fixed z-[90] min-w-[13rem] rounded-md border border-edge bg-panel p-1 shadow-xl">
      {items.map((i, n) =>
        i ? (
          <button
            key={i.label}
            role={i.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={i.checked}
            disabled={i.disabled}
            onClick={() => (onClose(), i.run())}
            className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs outline-none hover:bg-panel-3 focus:bg-panel-3 disabled:opacity-40 disabled:hover:bg-transparent ${i.danger ? "text-red-300" : "text-fg"}`}
          >
            <span className="flex w-4 shrink-0 justify-center text-muted">{i.checked ? <Check size={14} className="text-accent-2" /> : i.icon}</span>
            <span className="flex-1">{i.label}</span>
            {i.keys && <kbd className="pl-4 font-sans text-[10.5px] text-muted">{i.keys}</kbd>}
          </button>
        ) : (
          <div key={n} role="separator" className="my-1 border-t border-edge" />
        ),
      )}
    </div>
  );
}

/** File / Edit / View: with one open, moving to its neighbour opens that one. */
export function MenuBar({ menus }: { menus: { label: string; items: MenuItem[] }[] }) {
  const [open, setOpen] = useState<{ label: string; x: number; y: number } | null>(null);
  const show = (label: string, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setOpen({ label, x: r.left, y: r.bottom + 4 });
  };
  const now = menus.find((m) => m.label === open?.label);
  return (
    <div data-menu-bar className="flex shrink-0 items-center" role="menubar" aria-label="Main menu">
      {menus.map((m) => (
        <button
          key={m.label}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={open?.label === m.label}
          onClick={(e) => (open?.label === m.label ? setOpen(null) : show(m.label, e.currentTarget))}
          onPointerEnter={(e) => open && e.pointerType === "mouse" && show(m.label, e.currentTarget)}
          className={`rounded-md px-2 py-1 text-xs ${open?.label === m.label ? "bg-panel-3 text-fg" : "text-fg2 hover:bg-panel-3 hover:text-fg"}`}
        >
          {m.label}
        </button>
      ))}
      {open && now && <MenuList key={now.label} label={now.label} items={now.items} x={open.x} y={open.y} onClose={() => setOpen(null)} />}
    </div>
  );
}

// ----------------------------------------------------------------- dialogs

/** A window over the app: Escape and a click outside close it, Tab stays inside. */
export function Dialog({ title, onClose, children, className = "max-w-lg", right }: { title: string; onClose(): void; children: ReactNode; className?: string; right?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEscape(onClose);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!box.current!.contains(before)) box.current!.focus();
    return () => before?.focus?.();
  }, []);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const all = [...box.current!.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex='0']")].filter((x) => !(x as HTMLButtonElement).disabled && x.offsetParent);
    const [first, last] = [all[0], all[all.length - 1]];
    if (e.shiftKey ? document.activeElement === first || document.activeElement === box.current : document.activeElement === last) (e.preventDefault(), (e.shiftKey ? last : first)?.focus());
  };
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} onKeyDown={onKeyDown} className={`flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-lg border border-edge bg-panel text-fg shadow-2xl outline-none ${className}`}>
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-edge pl-4 pr-2">
          <h2 className="mr-auto truncate text-sm font-semibold">{title}</h2>
          {right}
          <IconButton label="Close" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  );
}

interface Question {
  title: string;
  body?: string;
  actions: { id: string; label: string; tone?: "primary" | "danger" }[];
}
let ask_: ((q: Question, done: (answer: string | null) => void) => void) | null = null;
/** Ask before something that cannot be taken back. Resolves to the chosen action, or null when cancelled. */
export const ask = (q: Question) => new Promise<string | null>((done) => (ask_ ? ask_(q, done) : done(null)));

export function AskHost() {
  const [now, setNow] = useState<{ q: Question; done(a: string | null): void } | null>(null);
  useEffect(() => {
    ask_ = (q, done) => setNow({ q, done });
    return () => void (ask_ = null);
  }, []);
  if (!now) return null;
  const answer = (a: string | null) => (setNow(null), now.done(a));
  return (
    <Dialog title={now.q.title} onClose={() => answer(null)} className="max-w-sm">
      {now.q.body && <p className="px-4 pt-3 text-xs leading-relaxed text-fg2">{now.q.body}</p>}
      <div className="flex flex-wrap justify-end gap-2 p-4">
        <button className="btn text-xs" onClick={() => answer(null)}>
          Cancel
        </button>
        {now.q.actions.map((a) => (
          <button key={a.id} onClick={() => answer(a.id)} className={`${a.tone === "primary" ? "btn-primary" : "btn"} text-xs ${a.tone === "danger" ? "!border-danger/60 text-red-300" : ""}`}>
            {a.label}
          </button>
        ))}
      </div>
    </Dialog>
  );
}
