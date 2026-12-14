"use client";
import { useEffect, useState } from "react";
import { AlertTriangle, Check, Cloud, HardDrive, LoaderCircle, PencilLine } from "lucide-react";
import { hasUnsavedChanges, useLabStore } from "@/lib/store/lab-store";

/** Says where the lab really is: cloud, this browser only, not saved yet, or failed. */
export function SaveStatus() {
  const status = useLabStore((s) => s.cloudSyncStatus);
  const error = useLabStore((s) => s.cloudError);
  const at = useLabStore((s) => s.lastSavedAt);
  const inCloud = useLabStore((s) => s.inCloud);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    const check = () => setDirty(hasUnsavedChanges(useLabStore.getState()));
    check();
    const t = setInterval(check, 1500);
    return () => clearInterval(t);
  }, [at, status]);
  const time = at ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  const s =
    status === "saving"
      ? { icon: <LoaderCircle size={13} className="animate-spin" />, text: "Saving…", cls: "text-muted", title: "Saving the lab" }
      : status === "error"
        ? { icon: <AlertTriangle size={13} />, text: "Not saved", cls: "text-red-400", title: error ?? "Saving failed" }
        : dirty
          ? { icon: <PencilLine size={13} />, text: "Unsaved changes", cls: "text-amber-400", title: at ? `Last saved ${time}. Autosave runs every 25 seconds.` : "Not saved yet. Autosave runs every 25 seconds." }
          : status === "synced"
            ? { icon: <Cloud size={13} />, text: `Saved ${time}`, cls: "text-green-400", title: `Saved in the cloud at ${time}` }
            : status === "offline"
              ? { icon: inCloud || error ? <AlertTriangle size={13} /> : <HardDrive size={13} />, text: "In this browser", cls: error ? "text-amber-400" : "text-muted", title: error ?? `Saved only in this browser at ${time}. It does not expire. Press Save to keep it in the cloud too.` }
              : { icon: <Check size={13} />, text: "Ready", cls: "text-muted", title: "Nothing to save yet" };
  return (
    <button
      onClick={() => useLabStore.getState().saveToCloud()}
      disabled={status === "saving"}
      className={`flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] hover:bg-panel-3 ${s.cls}`}
      title={`${s.title}\nClick to save now (Ctrl+S).`}
      data-testid="save-status"
    >
      {s.icon}
      <span className="hidden sm:inline" role="status">
        {s.text}
      </span>
    </button>
  );
}
