"use client";
/** Why does it fail? Runs the checker on the open lab, and makes a link other people (or an AI) can read. */
import { useEffect, useState } from "react";
import { CircleAlert, Copy, Info, Link2, LoaderCircle, Wrench, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { diagnose, Finding, Report } from "@/lib/diagnose";
import { fixPrompt, toMarkdown } from "@/lib/diagnose/markdown";
import { loadGrammarBrowser } from "@/lib/sonic/grammar";
import { IconButton, useEscape } from "@/components/ui/kit";

const BLAME = { configuration: "Your configuration", simulator: "The simulator", unclear: "Not clear" };

export function DiagnoseDialog({ onClose }: { onClose(): void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEscape(onClose);

  useEffect(() => {
    const s = useLabStore.getState();
    loadGrammarBrowser()
      .then(() => setReport(diagnose({ id: s.currentSessionId ?? undefined, name: s.labName, updatedAt: Date.now(), network: structuredClone(s.network), terminals: s.terminals })))
      .catch((e: Error) => setError(e.message));
  }, []);

  const copy = async (what: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(what);
    setTimeout(() => setCopied(null), 1800);
  };
  const makeLink = async () => {
    setBusy(true);
    setError(null);
    const r = await useLabStore.getState().saveToCloud();
    setBusy(false);
    const s = useLabStore.getState();
    if (!r.ok || s.cloudSyncStatus !== "synced") return setError(`${s.cloudError ?? r.error ?? "The lab could not be saved in the cloud"}. You can still copy the report below.`);
    setLink(`${location.origin}/api/diagnose/${r.id}`);
  };
  const prompt = report && fixPrompt(report);

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Diagnose this lab" className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl">
        <div className="flex items-center gap-2 border-b border-edge px-4 py-3">
          <h2 className="text-sm font-semibold">Diagnose this lab</h2>
          <IconButton label="Close" onClick={onClose} className="ml-auto">
            <X size={16} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          {!report && !error && (
            <p className="flex items-center gap-2 text-muted">
              <LoaderCircle size={14} className="animate-spin" /> Checking every device, cable and path…
            </p>
          )}
          {error && (
            <p role="alert" className="rounded-md border border-danger/40 p-2 text-red-300">
              {error}
            </p>
          )}
          {report && (
            <>
              <p className="text-sm leading-relaxed text-fg" data-testid="diagnose-summary">
                {report.summary}
              </p>
              {report.findings.map((f, i) => (
                <FindingCard key={i} f={f} />
              ))}
            </>
          )}
        </div>
        {report && (
          <div className="space-y-2 border-t border-edge bg-panel-2 p-4 text-xs">
            {link ? (
              <div className="flex items-center gap-2">
                <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Report link" className="min-w-0 flex-1 rounded border border-edge bg-panel px-2 py-1.5 font-mono text-[11px]" />
                <button className="btn text-xs" onClick={() => copy("link", link)}>
                  {copied === "link" ? "Copied" : "Copy link"}
                </button>
              </div>
            ) : (
              <p className="leading-relaxed text-muted">A link lets ChatGPT, Claude or a colleague read the report. It saves this lab in the cloud; anyone with the link can read it. Passwords are removed from the report.</p>
            )}
            <div className="flex flex-wrap gap-2">
              {!link && (
                <button className="btn-primary flex items-center gap-1.5 text-xs" onClick={makeLink} disabled={busy}>
                  <Link2 size={13} /> {busy ? "Saving…" : "Save and make a link"}
                </button>
              )}
              <button className="btn flex items-center gap-1.5 text-xs" onClick={() => copy("report", toMarkdown(report))}>
                <Copy size={13} /> {copied === "report" ? "Copied" : "Copy report"}
              </button>
              {prompt && (
                <button className="btn flex items-center gap-1.5 text-xs" onClick={() => copy("prompt", prompt)} title="For problems that may be in the simulator itself">
                  <Wrench size={13} /> {copied === "prompt" ? "Copied" : "Copy prompt to fix the simulator"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function FindingCard({ f }: { f: Finding }) {
  const Icon = f.severity === "info" ? Info : CircleAlert;
  const tone = f.severity === "error" ? "text-red-400" : f.severity === "warning" ? "text-amber-400" : "text-muted";
  return (
    <details open={f.severity === "error"} className="rounded-lg border border-edge bg-panel-2">
      <summary className="flex cursor-pointer items-start gap-2 p-2.5">
        <Icon size={14} className={`mt-0.5 shrink-0 ${tone}`} />
        <span className="flex-1 font-medium text-fg">{f.title}</span>
        <span className="shrink-0 text-[10.5px] text-muted">{BLAME[f.blame]}</span>
      </summary>
      <div className="space-y-1.5 border-t border-edge p-2.5 leading-relaxed text-fg2">
        <p>{f.why}</p>
        <p>
          <b className="font-semibold text-fg">Fix: </b>
          {f.fix}
        </p>
        {f.evidence.length > 0 && <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-sunken p-2 font-mono text-[10.5px] text-muted">{f.evidence.join("\n")}</pre>}
      </div>
    </details>
  );
}
