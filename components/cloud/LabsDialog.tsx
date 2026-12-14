"use client";
/** My labs: start, open, import, export, share and delete labs, and saved switch configurations. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FilePlus2, FileText, FolderOpen, Play, RefreshCw, Trash2, Upload, X } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { deleteSwitchSnapshot, listSessions, listSwitchSnapshots, loadSession, saveSwitchSnapshot } from "@/lib/firebase/session-service";
import { CloudSessionListItem, SwitchConfigDetail, SwitchSnapshot } from "@/lib/firebase/types";
import { SESSION_ID } from "@/lib/diagnose/session-id";
import { openLab } from "@/components/shell/open-lab";
import { Empty, IconButton, TabBar, useEscape } from "@/components/ui/kit";
import { SwitchConfigViewerModal } from "./SwitchConfigViewerModal";

const act = useLabStore.getState;

export function LabsDialog({ onClose }: { onClose(): void }) {
  const [tab, setTab] = useState<"labs" | "switches">("labs");
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [viewing, setViewing] = useState<{ name: string; switches: Record<string, SwitchConfigDetail> } | null>(null);
  useEscape(() => (viewing ? setViewing(null) : onClose()));
  return (
    <>
      <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3" onClick={(e) => e.target === e.currentTarget && onClose()}>
        <div role="dialog" aria-modal="true" aria-label="My labs" className="flex h-[min(680px,90vh)] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-edge bg-panel shadow-2xl">
          <TabBar<"labs" | "switches">
            label="Saved items"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: "labs", label: "My labs" },
              { id: "switches", label: "Saved switch configurations" },
            ]}
            right={
              <IconButton label="Close" onClick={onClose}>
                <X size={16} />
              </IconButton>
            }
          />
          {message && (
            <p role="status" className={`border-b border-edge px-4 py-2 text-xs ${message.error ? "text-red-300" : "text-green-300"}`}>
              {message.text}
            </p>
          )}
          {tab === "labs" ? <Labs onClose={onClose} say={setMessage} view={setViewing} /> : <Switches say={setMessage} view={setViewing} />}
        </div>
      </div>
      <SwitchConfigViewerModal open={!!viewing} onClose={() => setViewing(null)} sessionName={viewing?.name ?? ""} switches={viewing?.switches ?? {}} />
    </>
  );
}

type Say = (m: { error: boolean; text: string } | null) => void;
type ViewConfigs = (v: { name: string; switches: Record<string, SwitchConfigDetail> }) => void;

function Labs({ onClose, say, view }: { onClose(): void; say: Say; view: ViewConfigs }) {
  const currentId = useLabStore((s) => s.currentSessionId);
  const [labs, setLabs] = useState<CloudSessionListItem[] | null>(null);
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const refresh = useCallback(() => void listSessions().then(setLabs), []);
  useEffect(refresh, [refresh]);

  const start = (fn: () => void) => void openLab(fn).then(onClose);
  const open = async (raw: string) => {
    const id = /session_[A-Za-z0-9_-]+/.exec(raw)?.[0] ?? raw.trim(); // a pasted link works too
    if (!SESSION_ID.test(id)) return say({ error: true, text: "That is not a session ID. It looks like session_1794… and is in the top bar of the lab." });
    setBusy(true);
    let error: string | undefined;
    await openLab(async () => {
      const r = await act().loadFromCloud(id);
      error = r.ok ? undefined : r.error;
      if (r.ok) onClose();
    });
    setBusy(false);
    if (error) say({ error: true, text: `${error}. A lab that was never saved to the cloud can only be opened in the browser that made it.` });
  };
  const importFile = async (f: File) => {
    const text = await f.text();
    let ok = false;
    await openLab(() => (ok = act().importLab(text)));
    if (ok) onClose();
    else say({ error: true, text: `${f.name} is not a lab file exported from this simulator.` });
  };
  const exportFile = () => {
    const url = URL.createObjectURL(new Blob([act().exportLab()], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${act().labName.replace(/[^\w.-]+/g, "_") || "lab"}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const q = query.trim().toLowerCase();
  const shown = (labs ?? []).filter((l) => !q || l.name.toLowerCase().includes(q) || l.switchesSummary.some((s) => s.name.toLowerCase().includes(q)));
  return (
    <>
      <div className="flex flex-wrap gap-2 border-b border-edge p-3">
        <button className="btn flex items-center gap-1.5 text-xs" onClick={() => start(() => act().newLab())}>
          <FilePlus2 size={14} /> New lab
        </button>
        <button className="btn flex items-center gap-1.5 text-xs" onClick={() => start(() => act().loadSample())}>
          <Play size={14} /> Sample lab
        </button>
        <button className="btn flex items-center gap-1.5 text-xs" onClick={() => file.current?.click()}>
          <Upload size={14} /> Import file
        </button>
        <button className="btn flex items-center gap-1.5 text-xs" onClick={exportFile}>
          <Download size={14} /> Export file
        </button>
        <input ref={file} type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])} />
        <form
          className="flex min-w-[14rem] flex-1 gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void open(openId);
          }}
        >
          <input value={openId} onChange={(e) => setOpenId(e.target.value)} placeholder="Open by session ID or link" aria-label="Session ID or link" className="min-w-0 flex-1 rounded-md border border-edge bg-panel-2 px-2.5 text-xs text-fg" />
          <button className="btn text-xs" disabled={busy || !openId.trim()}>
            {busy ? "Opening…" : "Open"}
          </button>
        </form>
      </div>
      <div className="flex items-center gap-2 px-3 pt-3">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by lab or switch name" aria-label="Search labs" className="w-full max-w-xs rounded-md border border-edge bg-panel-2 px-2.5 py-1.5 text-xs text-fg" />
        <IconButton label="Refresh the list" onClick={refresh}>
          <RefreshCw size={14} />
        </IconButton>
        <span className="ml-auto text-[11px] text-muted">Labs saved or opened in this browser</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {labs && !shown.length && (
          <Empty icon={<FolderOpen size={26} />} title={q ? "No lab matches" : "No saved labs yet"}>
            {q ? "Try another name." : "Labs are saved here by themselves while you work. Press Save in the top bar to keep one in the cloud as well."}
          </Empty>
        )}
        <ul className="space-y-1.5">
          {shown.map((l) => (
            <li key={l.id} className={`flex flex-wrap items-center gap-2 rounded-lg border bg-panel-2 px-3 py-2 ${l.id === currentId ? "border-accent-2/60" : "border-edge"}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-fg">
                  {l.name} {l.id === currentId && <span className="ml-1 font-normal text-accent-2">open now</span>}
                </div>
                <div className="truncate text-[11px] text-muted">
                  {new Date(l.updatedAt).toLocaleString()} · {l.deviceCount} device{l.deviceCount === 1 ? "" : "s"}
                  {l.switchesSummary.length > 0 && ` · ${l.switchesSummary.map((s) => s.name).join(", ")}`}
                </div>
              </div>
              {confirmDelete === l.id ? (
                <>
                  <span className="text-[11px] text-red-300">Delete for good?</span>
                  <button
                    className="btn !border-danger/60 text-xs"
                    onClick={async () => {
                      const r = await act().deleteFromCloud(l.id);
                      setConfirmDelete(null);
                      say(r.ok ? { error: false, text: `Deleted “${l.name}”.` } : { error: true, text: r.error ?? "It could not be deleted" });
                      refresh();
                    }}
                  >
                    Delete
                  </button>
                  <button className="btn text-xs" onClick={() => setConfirmDelete(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  {l.switchCount > 0 && (
                    <IconButton
                      label="Show the switch configurations"
                      onClick={async () => {
                        const s = await loadSession(l.id);
                        if (s?.switches) view({ name: l.name, switches: s.switches });
                        else say({ error: true, text: "The configurations could not be read." });
                      }}
                    >
                      <FileText size={15} />
                    </IconButton>
                  )}
                  <IconButton label={`Delete ${l.name}`} onClick={() => setConfirmDelete(l.id)}>
                    <Trash2 size={15} />
                  </IconButton>
                  <button className="btn text-xs" disabled={busy || l.id === currentId} onClick={() => open(l.id)}>
                    Open
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

function Switches({ say, view }: { say: Say; view: ViewConfigs }) {
  const device = useLabStore((s) => (s.selectedDeviceId ? s.network.devices[s.selectedDeviceId] : undefined));
  const [list, setList] = useState<SwitchSnapshot[] | null>(null);
  const [name, setName] = useState("");
  const refresh = useCallback(() => void listSwitchSnapshots().then(setList), []);
  useEffect(refresh, [refresh]);
  const ready = device?.type === "switch";
  return (
    <>
      <form
        className="flex flex-wrap items-center gap-2 border-b border-edge p-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready) return;
          await saveSwitchSnapshot(device, name.trim() || `${device.name} configuration`);
          setName("");
          say({ error: false, text: `Saved the configuration of ${device.name}.` });
          refresh();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} disabled={!ready} placeholder={ready ? `Name, e.g. ${device.name} configuration` : "Select a switch on the canvas first"} aria-label="Name of the saved configuration" className="min-w-0 flex-1 rounded-md border border-edge bg-panel-2 px-2.5 py-1.5 text-xs text-fg disabled:opacity-60" />
        <button className="btn-primary text-xs disabled:opacity-50" disabled={!ready}>
          Save {ready ? device.name : "switch"}
        </button>
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {list && !list.length && <Empty title="No saved switch configurations">Keep the configuration of one switch here to look it up later.</Empty>}
        <ul className="space-y-1.5">
          {list?.map((s) => (
            <li key={s.id} className="flex items-center gap-2 rounded-lg border border-edge bg-panel-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold text-fg">{s.name}</div>
                <div className="text-[11px] text-muted">
                  {new Date(s.updatedAt).toLocaleDateString()} · {s.hostname} · {s.interfaces.length} ports{s.vlans.length ? ` · VLAN ${s.vlans.map((v) => v.id).join(", ")}` : ""}
                </div>
              </div>
              <button
                className="btn text-xs"
                onClick={() =>
                  view({
                    name: s.name,
                    switches: { [s.switchId]: { deviceId: s.switchId, name: s.name, hostname: s.hostname, ports: s.interfaces.length, interfaces: s.interfaces, vlans: s.vlans, features: s.features, routingTable: [], routingTable6: [], runningConfigText: s.runningConfigText } },
                  })
                }
              >
                Show
              </button>
              <IconButton
                label={`Delete ${s.name}`}
                onClick={async () => {
                  if (!confirm(`Delete the saved configuration “${s.name}”?`)) return;
                  await deleteSwitchSnapshot(s.id);
                  refresh();
                }}
              >
                <Trash2 size={15} />
              </IconButton>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
