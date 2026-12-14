"use client";
/** Where the lab is kept, who can open it, and its link. */
import { useState } from "react";
import { useLabStore } from "@/lib/store/lab-store";
import { isFirebaseConfigured } from "@/lib/firebase/config";
import type { Access } from "@/lib/firebase/types";
import { Dialog } from "@/components/ui/kit";

const WHO: Record<Access, string> = {
  private: "Private. Only this browser can open the lab.",
  shared: "Shared. Anybody with the link gets an own copy of the lab as you saved it last. They cannot change yours.",
  open: "Open. This lab has no owner, so anybody with the link can open it, change it and delete it.",
};

export function ShareDialog({ onClose }: { onClose(): void }) {
  const id = useLabStore((s) => s.currentSessionId)!;
  const access = useLabStore((s) => s.access);
  const inCloud = useLabStore((s) => s.inCloud);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState("");
  const cloud = isFirebaseConfigured();
  const out = inCloud && access !== "private";
  const link = `${location.origin}/topology-lab#${id}`;
  const copy = (what: string, text: string) =>
    navigator.clipboard.writeText(text).then(
      () => (setCopied(what), setTimeout(() => setCopied(""), 1500)),
      () => setError("The browser did not allow copying. Select the text and copy it yourself."),
    );
  const set = async (to: Access) => {
    setBusy(true);
    setError(null);
    const r = await useLabStore.getState().saveToCloud(undefined, { access: to });
    setBusy(false);
    const s = useLabStore.getState();
    if (!r.ok || s.cloudSyncStatus !== "synced") setError(r.error ?? s.cloudError ?? "The lab could not be saved in the cloud");
  };
  return (
    <Dialog title="Share this lab" onClose={onClose}>
      <div className="space-y-3 p-4 text-xs leading-relaxed text-fg2">
        <p data-testid="access">{WHO[inCloud ? access : "private"]}</p>
        <p className="text-muted">{inCloud ? "Kept in this browser and in the cloud." : "Kept in this browser."} It does not expire; it stays until you delete it.</p>
        {error && (
          <p role="alert" className="rounded-md border border-danger/40 p-2 text-red-300">
            {error}
          </p>
        )}
        {out && (
          <div className="flex gap-2">
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Link to this lab" className="min-w-0 flex-1 rounded border border-edge bg-panel-2 px-2 py-1.5 font-mono text-[11px] text-fg" />
            <button className="btn text-xs" onClick={() => copy("link", link)}>
              {copied === "link" ? "Copied" : "Copy link"}
            </button>
          </div>
        )}
        {cloud ? (
          <div className="flex flex-wrap gap-2">
            {!out && (
              <button className="btn-primary text-xs" disabled={busy} onClick={() => set("shared")}>
                {busy ? "Sharing…" : "Share by link"}
              </button>
            )}
            {out && (
              <button className="btn text-xs" disabled={busy} onClick={() => set("private")}>
                {busy ? "Saving…" : "Make it private"}
              </button>
            )}
          </div>
        ) : (
          <p className="text-muted">This site keeps labs only in the browser. To give the lab to somebody, use File, Export to a file.</p>
        )}
        <p className="flex flex-wrap items-center gap-2 border-t border-edge pt-3 text-muted">
          Session ID <code className="break-all font-mono text-[11px] text-fg2">{id}</code>
          <button className="text-accent-2 hover:underline" onClick={() => copy("id", id)}>
            {copied === "id" ? "Copied" : "Copy"}
          </button>
        </p>
      </div>
    </Dialog>
  );
}
