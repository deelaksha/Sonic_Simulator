"use client";
/**
 * Linux-style shell for the selected device. This is a TERMINAL UI/UX layer only:
 * every command is still routed through the existing simulation engine via the
 * store (execCommand). Scrollback + command history live in the store per device,
 * so switching PCs preserves each device's session.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TerminalSquare } from "lucide-react";
import { Empty } from "@/components/ui/kit";
import { useLabStore, TerminalLine } from "@/lib/store/lab-store";
import { commandNames, resolveCommand, LineKind } from "@/lib/commands";
import { cliModeFor, cliPrompt } from "@/lib/commands/sonic-cli";
import { loadGrammarBrowser, completeFor, helpFor, viewForStackTop, splitTyped } from "@/lib/sonic/grammar";
import { shellHelp } from "@/lib/commands/shell-help";
import { isSwitch } from "@/lib/models/device";
import { deviceOfTerminal, terminalNumber } from "@/lib/store/terminal-id";

const FILLER = "\u200b";
type Entry = { text: string; kind: "input" | "output"; lineKind?: LineKind };

// Commands that feel like a running process — output is revealed line-by-line
// and can be interrupted with Ctrl+C.
// tcpdump is not here: it is a live capture the store keeps feeding (liveCaptures).
const STREAM_CMDS = new Set(["ping", "ping6", "traceroute", "tracepath", "ntpdate", "dhclient", "ospf", "bgp"]);
const STREAM_MS = 240;
const IP_SUBS = ["addr", "link", "route", "neigh"];

/** In the shell `?` is help, except inside quotes or a URL / key=value word (`curl http://h/?q=1`). */
function literalQuestionMark(input: string): boolean {
  if (((input.match(/"/g) ?? []).length % 2) + ((input.match(/'/g) ?? []).length % 2) > 0) return true;
  return /[/=]/.test(input.split(/\s+/).pop() ?? "");
}

const OUT_CLASS: Record<string, string> = {
  error: "text-red-400",
  muted: "text-faint",
  success: "text-green-400",
  heading: "text-accent-2 font-semibold",
  normal: "text-fg2",
};

function commonPrefix(items: string[]): string {
  if (items.length === 0) return "";
  let p = items[0];
  for (const s of items) {
    while (!s.startsWith(p)) p = p.slice(0, -1);
  }
  return p;
}

/** Render a stored input line: colored prompt + command (bash `:~$` or sonic-cli `#`). */
function InputLine({ text }: { text: string }) {
  const i = text.indexOf(":~$");
  if (i >= 0) {
    return (
      <>
        <span className="text-green-400">{text.slice(0, i)}</span>
        <span className="text-sky-400">:~</span>
        <span className="text-muted">$</span>
        <span className="text-fg">{text.slice(i + 3)}</span>
      </>
    );
  }
  // Modal sonic-cli prompt: "sonic# cmd" / "sonic(config-if-Ethernet0)# cmd".
  const h = text.indexOf("# ");
  if (h >= 0) {
    return (
      <>
        <span className="text-green-400">{text.slice(0, h + 1)}</span>
        <span className="text-fg">{text.slice(h + 1)}</span>
      </>
    );
  }
  return <span className="text-green-400">{text}</span>;
}

/** `active`: this one gets the keyboard when several are shown side by side. */
export function Terminal({ id: termId, active = true }: { id?: string; active?: boolean }) {
  const device = useLabStore((s) => (termId ? s.network.devices[deviceOfTerminal(termId)] : undefined));
  const lines = useLabStore((s) => (termId ? s.terminals[termId] : undefined));
  const history = useLabStore((s) => (termId ? s.terminalHistory[termId] : undefined));
  const execCommand = useLabStore((s) => s.execCommand);
  const appendTerminal = useLabStore((s) => s.appendTerminal);
  const clearScreen = useLabStore((s) => s.clearScreen);
  const pushHistory = useLabStore((s) => s.pushHistory);
  const focusNonce = useLabStore((s) => s.terminalFocusNonce);
  const cliOverride = useLabStore((s) => (termId ? s.cliMode[termId] : undefined));
  // A running tcpdump owns this device's terminal until -c count or Ctrl+C.
  const capturing = useLabStore((s) => (termId ? !!s.liveCaptures[termId] : false));
  const stopLiveCapture = useLabStore((s) => s.stopLiveCapture);

  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const [histIndex, setHistIndex] = useState(-1);
  const [focused, setFocused] = useState(false);
  const [running, setRunning] = useState(false);
  /** A program waits for a password: what is typed is not shown, and not kept in the history. */
  const [asking, setAsking] = useState<{ text: string; command: string; tries: number } | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const hiddenRef = useRef<HTMLInputElement>(null);
  const atBottomRef = useRef(true);
  const procRef = useRef<{ deviceId: string; remaining: Entry[]; cancelled: boolean; timer: ReturnType<typeof setTimeout> | null } | null>(null);

  const completions = useMemo(() => Array.from(new Set([...commandNames(), "exit", "sonic-cli"])).sort(), []);

  const user = (device?.config.hostname ?? "device").toLowerCase().replace(/\s+/g, "-");
  // SONiC switches log in as `admin@<hostname>`; PCs/servers stay in normal Linux mode.
  const sonic = device ? isSwitch(device.type) : false;
  const mgmtIp = sonic ? device?.interfaces.find((i) => i.management)?.ipv4[0] : undefined;
  // Modal sonic-cli: switches boot into `sonic#`; `exit` drops to the bash shell.
  const cliStack = cliModeFor(device, cliOverride);
  const modal = cliStack.length > 0;
  const bashUser = sonic ? `admin@${user}` : `${user}@networklab`;
  const bashPrompt = `${bashUser}:~$`;
  const promptText = modal ? cliPrompt(cliStack, user) : bashPrompt;

  // auto-scroll to bottom on new output unless the user scrolled up
  useEffect(() => {
    if (atBottomRef.current) scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [lines]);

  useEffect(() => {
    if (focusNonce && active) hiddenRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusNonce]);
  const activeRef = useRef(active);
  activeRef.current = active;

  // On device switch: flush any running process to its device, reset the line.
  useEffect(() => {
    const p = procRef.current;
    if (p) {
      if (p.timer) clearTimeout(p.timer);
      if (p.remaining.length) appendTerminal(p.deviceId, p.remaining);
      procRef.current = null;
      setRunning(false);
    }
    setInput("");
    setCursor(0);
    setHistIndex(-1);
    setAsking(null);
    atBottomRef.current = true;
    if (activeRef.current) hiddenRef.current?.focus();
  }, [termId, appendTerminal]);

  // Closed while a command still prints: the rest is there when it is opened again.
  useEffect(() => () => {
    const p = procRef.current;
    procRef.current = null;
    if (p?.timer) clearTimeout(p.timer);
    if (p?.remaining.length) appendTerminal(p.deviceId, p.remaining);
  }, [appendTerminal]);

  // Load the real device KLISH grammar (drives sonic-cli tab-completion + `?` help).
  const [, setGrammarReady] = useState(0);
  useEffect(() => {
    loadGrammarBrowser().then(() => setGrammarReady((n) => n + 1));
  }, []);

  // --- streaming (running-process feel) ---
  const stepStream = useCallback(() => {
    const p = procRef.current;
    if (!p || p.cancelled) return;
    if (p.remaining.length === 0) {
      procRef.current = null;
      setRunning(false);
      return;
    }
    appendTerminal(p.deviceId, [p.remaining.shift() as Entry]);
    p.timer = setTimeout(stepStream, STREAM_MS);
  }, [appendTerminal]);

  const cancelRun = useCallback(
    (interrupted: boolean) => {
      const p = procRef.current;
      if (!p) return;
      if (p.timer) clearTimeout(p.timer);
      p.cancelled = true;
      if (interrupted) {
        // The simulation ran the whole command at once; only its output came line by line. So the
        // statistics count every probe, as the port counters do, and the lines left out are announced.
        const stats = p.remaining.findIndex((e) => /^--- .* statistics ---$/.test(e.text));
        const hidden = p.remaining.slice(0, stats < 0 ? undefined : stats).filter((e) => e.text).length;
        p.remaining = stats < 0 ? [] : p.remaining.slice(stats);
        appendTerminal(p.deviceId, [
          { text: "^C", kind: "output", lineKind: "muted" },
          ...(hidden ? [{ text: `(simulator) the command had already run; ${hidden} more line${hidden === 1 ? "" : "s"} not shown`, kind: "output" as const, lineKind: "muted" as const }] : []),
        ]);
      }
      if (p.remaining.length) appendTerminal(p.deviceId, p.remaining);
      procRef.current = null;
      setRunning(false);
    },
    [appendTerminal],
  );

  /** Run one line. The mode is read from the store: in a multi-line paste every line can change it. */
  const runLine = useCallback((raw: string, stream: boolean) => {
    if (!termId) return;
    const trimmed = raw.trim();
    const now = useLabStore.getState();
    const stack = cliModeFor(now.network.devices[deviceOfTerminal(termId)], now.cliMode[termId]);
    const modal = stack.length > 0;
    appendTerminal(termId, [{ text: `${modal ? cliPrompt(stack, user) : bashPrompt} ${raw}`, kind: "input" }]);
    if (!trimmed) return;

    pushHistory(termId, trimmed);
    const name = trimmed.split(/\s+/)[0];

    // Modal sonic-cli: execCommand handles the grammar + mode transitions; the
    // prompt re-renders reactively from the store's cliMode. No streaming here.
    if (modal) {
      const res = execCommand(termId, trimmed);
      if (res.clear) {
        clearScreen(termId);
        return;
      }
      appendTerminal(
        termId,
        res.output.map((o) => ({ text: o.text, kind: "output", lineKind: o.kind })),
      );
      return;
    }

    // bash shell
    if (name === "exit" || name === "logout") {
      appendTerminal(termId, [{ text: "logout", kind: "output", lineKind: "muted" }]);
      return;
    }
    if (name !== "sonic-cli" && !resolveCommand(name)) {
      appendTerminal(termId, [
        { text: `bash: ${name}: command not found`, kind: "output", lineKind: "error" },
      ]);
      return;
    }

    const res = execCommand(termId, trimmed);
    if (res.clear) {
      clearScreen(termId);
      return;
    }
    const entries: Entry[] = res.output.map((o) => ({ text: o.text, kind: "output", lineKind: o.kind }));
    if (res.passwordPrompt) setAsking({ ...res.passwordPrompt, tries: 1 });
    if (stream && STREAM_CMDS.has(name) && entries.length > 0) {
      procRef.current = { deviceId: termId, remaining: entries, cancelled: false, timer: null };
      setRunning(true);
      stepStream();
    } else {
      appendTerminal(termId, entries);
    }
  }, [termId, user, bashPrompt, appendTerminal, pushHistory, execCommand, clearScreen, stepStream]);

  const submit = useCallback(() => {
    if (asking && termId) {
      setInput("");
      setCursor(0);
      const { output } = execCommand(termId, `sshpass -p ${input.includes("'") ? `"${input}"` : `'${input}'`} ${asking.command}`);
      const again = asking.tries < 3 && output.some((o) => o.text.startsWith("Permission denied"));
      appendTerminal(termId, [{ text: asking.text, kind: "output" }, ...output.map((o) => ({ text: o.text, kind: "output" as const, lineKind: o.kind }))]);
      setAsking(again ? { ...asking, tries: asking.tries + 1 } : null);
      return;
    }
    setInput("");
    setCursor(0);
    setHistIndex(-1);
    runLine(input, true);
  }, [input, runLine, asking, termId, execCommand, appendTerminal]);

  const complete = useCallback(() => {
    if (!termId) return;
    // Modal sonic-cli: complete against the real device grammar for this view.
    if (modal) {
      const view = viewForStackTop(cliStack[cliStack.length - 1]);
      const r = completeFor(view, input);
      if (r.completed !== undefined) {
        const { typed } = splitTyped(input);
        const done = `${typed.length ? typed.join(" ") + " " : ""}${r.completed} `;
        setInput(done);
        setCursor(done.length);
      } else if (r.candidates.length > 0) {
        appendTerminal(termId, [
          { text: `${promptText} ${input}`, kind: "input" },
          { text: r.candidates.map((c) => c.token).join("  "), kind: "output", lineKind: "muted" },
        ]);
      }
      return;
    }
    const parts = input.split(/\s+/);
    const apply = (prefix: string, options: string[], leading: string) => {
      const matches = options.filter((o) => o.startsWith(prefix));
      if (matches.length === 0) return;
      if (matches.length === 1) {
        const done = `${leading}${matches[0]} `;
        setInput(done);
        setCursor(done.length);
        return;
      }
      const common = commonPrefix(matches);
      if (common.length > prefix.length) {
        const partial = `${leading}${common}`;
        setInput(partial);
        setCursor(partial.length);
      } else {
        appendTerminal(termId, [
          { text: `${promptText} ${input}`, kind: "input" },
          { text: matches.join("  "), kind: "output", lineKind: "muted" },
        ]);
      }
    };
    if (parts.length <= 1) apply(parts[0] ?? "", completions, "");
    else if (parts[0] === "ip" && parts.length === 2) apply(parts[1], IP_SUBS, "ip ");
  }, [input, termId, completions, appendTerminal, promptText, modal, cliStack]);

  // `?` context help: list the commands/args valid at the cursor — KLISH from the
  // device grammar, the Linux/Click shell from the command registry (shell-help.ts).
  const showHelp = useCallback(() => {
    if (!termId) return;
    const cands = modal ? helpFor(viewForStackTop(cliStack[cliStack.length - 1]), input) : shellHelp(input);
    const body = cands.length
      ? cands.map((c) => ({ text: `  ${c.token.padEnd(24)} ${c.help}`, kind: "output" as const, lineKind: "muted" as const }))
      : [{ text: "  % No matching commands", kind: "output" as const, lineKind: "muted" as const }];
    appendTerminal(termId, [{ text: `${promptText} ${input}?`, kind: "input" }, ...body]);
  }, [input, termId, appendTerminal, promptText, cliStack, modal]);

  const recallHistory = useCallback(
    (dir: -1 | 1) => {
      const h = history ?? [];
      if (h.length === 0) return;
      let idx = histIndex;
      if (dir === -1) idx = idx < 0 ? h.length - 1 : Math.max(0, idx - 1);
      else {
        if (idx < 0) return;
        idx = idx + 1;
        if (idx >= h.length) {
          setHistIndex(-1);
          setInput("");
          setCursor(0);
          return;
        }
      }
      setHistIndex(idx);
      setInput(h[idx]);
      setCursor(h[idx].length);
    },
    [history, histIndex],
  );

  const insert = (text: string) => {
    setInput(input.slice(0, cursor) + text + input.slice(cursor));
    setCursor(cursor + text.length);
  };
  const erase = () => {
    if (cursor === 0) return;
    setInput(input.slice(0, cursor - 1) + input.slice(cursor));
    setCursor(cursor - 1);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const ctrl = e.ctrlKey || e.metaKey;

      if (ctrl && e.key.toLowerCase() === "l") {
        e.preventDefault();
        if (termId) clearScreen(termId);
        return;
      }
      if (ctrl && e.key.toLowerCase() === "c") {
        if (e.shiftKey) return; // Ctrl+Shift+C → let the browser copy
        if (typeof window !== "undefined" && window.getSelection()?.toString()) return; // copy selection
        e.preventDefault();
        if (capturing && termId) {
          appendTerminal(termId, [{ text: "^C", kind: "output", lineKind: "muted" }]);
          stopLiveCapture(termId);
          return;
        }
        if (running) {
          cancelRun(true);
          return;
        }
        if (termId) appendTerminal(termId, [asking ? { text: `${asking.text}^C`, kind: "output" } : { text: `${promptText} ${input}^C`, kind: "input" }]);
        setAsking(null);
        setInput("");
        setCursor(0);
        setHistIndex(-1);
        return;
      }
      if (e.key === "PageUp" || e.key === "PageDown") {
        e.preventDefault();
        const el = scrollRef.current;
        if (el) el.scrollBy({ top: (e.key === "PageUp" ? -1 : 1) * el.clientHeight * 0.9 });
        return;
      }

      if (running || capturing) return; // foreground process owns the terminal

      if (e.key === "Enter") {
        e.preventDefault();
        submit();
      } else if (e.key === "Backspace") {
        e.preventDefault();
        erase();
      } else if (e.key === "Delete") {
        e.preventDefault();
        setInput(input.slice(0, cursor) + input.slice(cursor + 1));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        setCursor(Math.max(0, cursor - 1));
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setCursor(Math.min(input.length, cursor + 1));
      } else if (e.key === "Home" || (ctrl && e.key.toLowerCase() === "a")) {
        e.preventDefault();
        setCursor(0);
      } else if (e.key === "End" || (ctrl && e.key.toLowerCase() === "e")) {
        e.preventDefault();
        setCursor(input.length);
      } else if (ctrl && e.key.toLowerCase() === "u") {
        e.preventDefault();
        setInput(input.slice(cursor));
        setCursor(0);
      } else if (ctrl && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setInput(input.slice(0, cursor));
      } else if (ctrl && e.key.toLowerCase() === "w") {
        e.preventDefault();
        const left = input.slice(0, cursor).replace(/\s*\S+\s*$/, "");
        setInput(left + input.slice(cursor));
        setCursor(left.length);
      } else if (asking && (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Tab")) {
        e.preventDefault();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        recallHistory(-1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        recallHistory(1);
      } else if (e.key === "Tab") {
        e.preventDefault();
        complete();
      } else if (e.key === "?" && !asking && (modal || (cursor === input.length && !literalQuestionMark(input)))) {
        e.preventDefault();
        showHelp();
      } else if (e.key.length === 1 && !ctrl && !e.altKey) {
        e.preventDefault();
        insert(e.key);
      }
  };

  // On-screen keyboards do not say which key was pressed; the text arrives in the input field instead.
  // The field always holds one invisible character, so that deleting it can be noticed too.
  const onInput = (e: React.FormEvent<HTMLInputElement>) => {
    const typed = e.currentTarget.value;
    e.currentTarget.value = FILLER;
    if (running || capturing) return;
    if (!typed) erase();
    else insert(typed.replace(FILLER, ""));
  };

  const onPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
      e.preventDefault();
      if (running || capturing) return;
      if (asking) return insert(e.clipboardData.getData("text").split(/[\r\n]/)[0]);
      // Like a real terminal: every complete line runs, what follows the last line break stays to be edited.
      const lines = (input.slice(0, cursor) + e.clipboardData.getData("text")).split(/\r\n|\r|\n/);
      const rest = lines.pop()!;
      lines.slice(0, 2000).forEach((l) => runLine(l, false));
      setInput(rest + input.slice(cursor));
      setCursor(rest.length);
  };

  const focusInput = () => {
    if (typeof window !== "undefined" && window.getSelection()?.toString()) return; // don't steal a selection
    hiddenRef.current?.focus();
  };

  if (!termId || !device) {
    return (
      <Empty icon={<TerminalSquare size={26} />} title="No terminal open">
        Click a device, or choose one with the + above.
      </Empty>
    );
  }

  const shown = asking ? "" : input;
  const before = shown.slice(0, cursor);
  const at = shown.slice(cursor, cursor + 1) || " ";
  const after = shown.slice(cursor + 1);

  return (
    <div className="relative flex h-full flex-col bg-sunken" data-theme="dark" onMouseUp={focusInput}>
      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (el) atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
        }}
        className="flex-1 overflow-y-auto px-3 py-2 font-mono text-[12.5px] leading-relaxed"
      >
        {sonic ? (
          <>
            <div className="text-faint">SONiC Software Version: SONiC-OS-networklab-sim</div>
            <div className="text-faint">
              eth0 (management): {mgmtIp ? `${mgmtIp.address}/${mgmtIp.prefix}` : "unconfigured"}
            </div>
            <div className="text-faint">
              sonic-cli — `configure terminal` to configure, `exit` for the bash shell.
            </div>
          </>
        ) : (
          <div className="text-faint">Linux networklab 6.1.0-networklab (tty1)</div>
        )}
        <div className="mb-1 text-faint">&nbsp;</div>

        {lines?.map((line: TerminalLine) => (
          <div key={line.id} className="whitespace-pre-wrap break-all [content-visibility:auto] [contain-intrinsic-size:auto_20px]">
            {line.kind === "input" ? (
              <InputLine text={line.text} />
            ) : (
              <span className={OUT_CLASS[line.lineKind ?? "normal"] ?? OUT_CLASS.normal}>
                {line.text || " "}
              </span>
            )}
          </div>
        ))}

        {/* live prompt line — hidden while a foreground process runs */}
        {!running && !capturing && (
          <div className="whitespace-pre-wrap break-all">
            {asking ? (
              <span className="text-fg">{asking.text}</span>
            ) : modal ? (
              <span className="text-green-400">{promptText} </span>
            ) : (
              <>
                <span className="text-green-400">{bashUser}</span>
                <span className="text-sky-400">:~</span>
                <span className="text-muted">$</span>{" "}
              </>
            )}
            <span className="text-fg">{before}</span>
            <span className={focused ? "term-cursor bg-accent-2 text-sunken" : "bg-[#33404f] text-fg"}>
              {at}
            </span>
            <span className="text-fg">{after}</span>
          </div>
        )}
      </div>

      {/* off-screen input captures keystrokes; output stays selectable */}
      <input
        ref={hiddenRef}
        onKeyDown={onKey}
        onPaste={onPaste}
        onInput={onInput}
        defaultValue={FILLER}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="fixed -top-96 left-0 h-1 w-1 opacity-0"
        aria-label={`Terminal of ${device.name}${terminalNumber(termId) > 1 ? ` (${terminalNumber(termId)})` : ""}`}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
    </div>
  );
}
