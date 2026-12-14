"use client";
/** One configuration command on its way through SONiC: the step, who does it, and the entries it changed (lib/sonicdb/flow.ts). */
import { Fragment, useMemo, useState } from "react";
import { Cpu, Database, MemoryStick, Settings2, SquareTerminal } from "lucide-react";
import { Device } from "@/lib/models/device";
import type { ConfigChange } from "@/lib/store/config-changes";
import type { DbChange } from "@/lib/sonicdb/explain";
import { configFlows, FlowStep, objectNames } from "@/lib/sonicdb/flow";

export const OP = { added: "border-l-ok text-green-300", modified: "border-l-warn text-amber-300", removed: "border-l-danger text-red-300" } as const;
const ICON: Partial<Record<FlowStep["id"], React.ReactNode>> = { cli: <SquareTerminal size={12} />, config: <Database size={12} />, appl: <Database size={12} />, asic: <Database size={12} />, state: <Database size={12} />, chip: <Cpu size={12} />, kernel: <MemoryStick size={12} /> };

/** Text with the name of every SAI object ID next to it. */
export function WithNames({ text, names, onFollow }: { text: string; names: Map<string, string>; onFollow?(oid: string): void }) {
  if (!names.size || !text.includes("oid:")) return <>{text}</>;
  return (
    <>
      {text.split(/(oid:0x[0-9a-f]+)/).map((t, i) =>
        i % 2 && names.has(t) ? (
          <Fragment key={i}>
            {onFollow ? (
              <button className="text-accent-2 underline decoration-dotted" onClick={() => onFollow(t)} title="Go to this object">
                {t}
              </button>
            ) : (
              t
            )}
            <span className="font-sans text-[10px] text-violet-300"> ({names.get(t)})</span>
          </Fragment>
        ) : (
          t
        ),
      )}
    </>
  );
}

const SHOWN = 12;
function Rows({ rows, names }: { rows: DbChange[]; names: Map<string, string> }) {
  const [all, setAll] = useState(false);
  return (
    <>
      {(all ? rows : rows.slice(0, SHOWN)).map((r) => (
        <div key={`${r.db}${r.key}`} className={`mt-1 border-l-2 bg-panel-2 px-2 py-1 font-mono text-[10.5px] ${OP[r.op]}`}>
          <span className="mr-1.5 font-sans text-[10px]">{r.op}</span>
          <span className="break-all text-fg">
            <WithNames text={r.key} names={names} />
          </span>
          {r.fields
            .filter((f) => f.field !== "NULL")
            .map((f) => (
              <div key={f.field} className="break-all pl-3 text-fg2">
                <span className="text-muted">{f.field}</span>: {f.before !== undefined && <span className="text-faint line-through">{f.before}</span>} {f.after !== undefined && <WithNames text={f.after} names={names} />}
              </div>
            ))}
        </div>
      ))}
      {rows.length > SHOWN && (
        <button className="mt-1 text-[11px] text-accent-2 hover:underline" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </>
  );
}

export function ChangeFlow({ change, device }: { change: ConfigChange; device: Device }) {
  const { flows, other } = useMemo(() => configFlows(change.effects ?? [], change.via ?? "click"), [change]);
  const names = useMemo(() => objectNames(device), [device]);
  const [pick, setPick] = useState(0);
  const flow = flows[Math.min(pick, flows.length - 1)];
  return (
    <div data-testid="change-flow">
      <p className="mb-2 break-all font-mono text-[11px] text-fg2">
        <span className="text-muted">{new Date(change.ts).toLocaleTimeString()}</span> {change.command}
      </p>
      {flows.length > 1 && (
        <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Kinds of configuration this command changed">
          {flows.map((f, i) => (
            <button key={f.name} onClick={() => setPick(i)} aria-pressed={f === flow} className={`rounded border px-1.5 py-0.5 text-[11px] ${f === flow ? "border-accent-2 text-accent-2" : "border-edge text-muted hover:text-fg"}`}>
              {f.name}
            </button>
          ))}
        </div>
      )}
      {flow && (
        <ol>
          {flow.steps.map((s, i) => (
            <li key={s.id} data-step={s.id} className={`relative pl-7 ${i < flow.steps.length - 1 ? "pb-3 before:absolute before:bottom-0 before:left-[10px] before:top-5 before:w-px before:bg-edge" : ""}`}>
              <span className={`absolute left-0 top-0 flex h-[21px] w-[21px] items-center justify-center rounded-full border ${s.changes.length ? "border-accent-2 text-accent-2" : "border-edge text-muted"}`}>{ICON[s.id] ?? <Settings2 size={12} />}</span>
              <h4 className="text-[11.5px] font-semibold leading-[21px] text-fg">{s.who}</h4>
              <p className="text-[11px] text-muted">{s.what}</p>
              <Rows rows={s.changes} names={names} />
            </li>
          ))}
        </ol>
      )}
      {flow?.note && <p className="mt-3 rounded border border-edge bg-panel-2 p-2 text-[11px] text-muted">{flow.note}</p>}
      {other.length > 0 && (
        <div className="mt-3">
          <h4 className="text-[11.5px] font-semibold text-fg">Also changed at the same moment</h4>
          <Rows rows={other} names={names} />
        </div>
      )}
      <p className="mt-3 text-[11px] text-muted">The simulator does all of this in one step. What follows later, such as LACP, a learned route or an ARP answer, is in the tables and the log.</p>
    </div>
  );
}
