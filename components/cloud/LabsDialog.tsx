"use client";
/** Saved labs: open or delete one, or open one by its ID; and saved switch configurations. */
import { useCallback, useEffect, useState } from "react";
import { FileText, FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { useLabStore } from "@/lib/store/lab-store";
import { deleteSwitchSnapshot, listSessions, listSwitchSnapshots, loadSession } from "@/lib/firebase/session-service";
import { CloudSessionListItem, SwitchConfigDetail, SwitchSnapshot } from "@/lib/firebase/types";
import { SESSION_ID } from "@/lib/diagnose/session-id";
import { openLab } from "@/components/shell/open-lab";
import { ask, Dialog, Empty, IconButton, TabBar } from "@/components/ui/kit";
import { SwitchConfigDialog } from "./SwitchConfigDialog";

const act = useLabStore.getState;

export function LabsDialog({ onClose }: { onClose(): void }) {
  const [tab, setTab] = useState<"labs" | "switches">("labs");
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [viewing, setViewing] = useState<{ name: string; switches: Record<string, SwitchConfigDetail> } | null>(null);
  return (
    <>
    <Dialog title="Saved labs" onClose={onClose} className="h-[min(680px,92dvh)] max-w-3xl">
      <TabBar<"labs" | "switches">
        label="Saved items"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "labs", label: "Labs" },
          { id: "switches", label: "Switch configurations" },
        ]}
      />
      {message && (
        <p role="status" className={`border-b border-edge px-4 py-2 text-xs ${message.error ? "text-red-300" : "text-green-300"}`}>
          {message.text}
        </p>
      )}
      {tab === "labs" ? <Labs onClose={onClose} say={setMessage} view={setViewing} /> : <Switches view={setViewing} />}
    </Dialog>
    {viewing && <SwitchConfigDialog {...viewing} onClose={() => setViewing(null)} />}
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
  const refresh = useCallback(() => void listSessions().then(setLabs), []);
  useEffect(refresh, [refresh]);

  const remove = async (l: CloudSessionListItem) => {
    const yes = await ask({ title: `Delete “${l.name}”?`, body: "It is removed from this browser and from the cloud. This cannot be undone.", actions: [{ id: "yes", label: "Delete", tone: "danger" }] });
    if (!yes) return;
    const r = await act().deleteFromCloud(l.id);
    say(r.ok ? { error: false, text: `Deleted “${l.name}”.` } : { error: true, text: r.error ?? "It could not be deleted" });
    refresh();
  };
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

  const q = query.trim().toLowerCase();
  const shown = (labs ?? []).filter((l) => !q || l.name.toLowerCase().includes(q) || l.switchesSummary.some((s) => s.name.toLowerCase().includes(q)));
  return (
    <>
      <div className="border-b border-edge p-3">
        <form
          className="flex gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void open(openId);
          }}
        >
          <input value={openId} onChange={(e) => setOpenId(e.target.value)} placeholder="Open by session ID or link" aria-label="Session ID or link" className="min-w-0 flex-1 rounded-md border border-edge bg-panel-2 px-2.5 py-1.5 text-xs text-fg" />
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
            {q ? "Try another name." : "Labs are saved here by themselves while you work. File, Save keeps one in the cloud as well."}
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
                  <IconButton label={`Delete ${l.name}`} onClick={() => remove(l)}>
                    <Trash2 size={15} />
                  </IconButton>
                  <button className="btn text-xs" disabled={busy || l.id === currentId} onClick={() => open(l.id)}>
                    Open
                  </button>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

function Switches({ view }: { view: ViewConfigs }) {
  const [list, setList] = useState<SwitchSnapshot[] | null>(null);
  const refresh = useCallback(() => void listSwitchSnapshots().then(setList), []);
  useEffect(refresh, [refresh]);
  return (
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {list && !list.length && <Empty title="No saved switch configurations">Select a switch, open Config in the inspector and press Save a copy to keep its configuration here.</Empty>}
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
                  if (!(await ask({ title: `Delete “${s.name}”?`, body: "The saved copy is removed. No switch is changed.", actions: [{ id: "yes", label: "Delete", tone: "danger" }] }))) return;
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
  );
}
