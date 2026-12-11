"use client";
import { useState } from "react";
import { compName } from "@/lib/archsim/catalog";
import { useArch } from "@/lib/archsim/store";
import type { DbName, Dbs } from "@/lib/archsim/types";
import { BoardView } from "@/components/archsim/BoardView";
import { CliTerminal } from "@/components/archsim/BottomPanels";
import { DB_TABS, DbBrowser } from "@/components/archsim/Inspector";
import { Page, Section } from "../ui";

export function SoftwarePage() {
  return (
    <div className="h-full min-h-[420px]">
      <BoardView mode="software" />
    </div>
  );
}

export function TerminalPage() {
  return (
    <div className="h-full min-h-[360px]">
      <CliTerminal />
    </div>
  );
}

export function DatabasesPage() {
  const [db, setDb] = useState<DbName>("CONFIG_DB");
  return (
    <div className="h-full min-h-[360px]">
      <DbBrowser tabs={DB_TABS} cur={db} set={setDb} note="Live redis contents of this session (or of the step you are tracing). New / modified / deleted keys of the current step are highlighted." />
    </div>
  );
}

const n = (d: Dbs, db: DbName, pre = "") => Object.keys(d[db] ?? {}).filter((k) => k.startsWith(pre)).length;

/** container → daemons (component ids) + one line of live state derived from the DBs */
const CONTAINERS: { name: string; daemons: string[]; state(d: Dbs): string }[] = [
  { name: "database", daemons: ["config_db", "appl_db", "state_db", "asic_db", "counters_db"], state: (d) => `redis: ${(["CONFIG_DB", "APPL_DB", "STATE_DB", "ASIC_DB", "COUNTERS_DB"] as DbName[]).map((x) => `${x.replace("_DB", "")} ${n(d, x)}`).join(" · ")} keys` },
  { name: "mgmt-framework", daemons: ["restconf", "translib", "cvl", "xfmr", "yang"], state: () => "rest_server listening on :443 (KLISH actioners call it)" },
  { name: "swss", daemons: ["orchagent", "vlanmgrd", "intfmgrd", "portmgrd", "sflowmgrd", "vxlanmgrd", "neighsyncd"], state: (d) => `${n(d, "APPL_DB")} APPL_DB entries consumed · ${n(d, "STATE_DB", "VLAN_TABLE|")} VLANs ready` },
  { name: "syncd", daemons: ["syncd", "sai", "sdk"], state: (d) => `${n(d, "ASIC_DB")} SAI objects in ASIC_DB` },
  { name: "bgp (FRR)", daemons: ["bgpcfgd", "bgpd", "ospfd", "zebra", "fpmsyncd"], state: (d) => `${n(d, "DAEMON", "frr|rib|")} RIB routes · ${n(d, "DAEMON", "bgp|neighbor|")} BGP peers · ${n(d, "DAEMON", "ospf|neighbor|")} OSPF nbrs` },
  { name: "lldp", daemons: ["lldpd"], state: (d) => `${n(d, "APPL_DB", "LLDP_ENTRY_TABLE:")} LLDP neighbours` },
  { name: "teamd", daemons: ["teamd"], state: (d) => `${n(d, "APPL_DB", "LAG_TABLE:")} PortChannels` },
  { name: "iccpd", daemons: ["iccpd"], state: (d) => `${n(d, "DAEMON", "mclag|") - n(d, "DAEMON", "mclag|redirect|")} MC-LAG domain(s)` },
  { name: "sflow", daemons: ["hsflowd"], state: (d) => `sFlow ${d.CONFIG_DB?.["SFLOW|global"]?.admin_state ?? "down"} · ${n(d, "DAEMON", "hsflowd|collector|")} collector(s)` },
  { name: "pmon", daemons: ["pmon"], state: (d) => `ASIC ${d.STATE_DB?.["TEMPERATURE_INFO|ASIC"]?.temperature ?? "?"} °C · ${n(d, "STATE_DB", "TRANSCEIVER_INFO|")} transceivers` },
  { name: "ntp (host)", daemons: ["ntpd"], state: () => "time sync" },
];

export function ContainersPage() {
  const live = useArch((s) => s.live);
  const select = useArch((s) => s.select);
  const v = useArch((s) => s.vendor);
  const ready = live.dbs.STATE_DB?.["FEATURE|system"]?.state === "ready";
  return (
    <Page>
      <p className="text-xs text-muted">
        <code className="text-code">docker ps</code> — every SONiC feature runs in its own container, started by systemd. Click a daemon for its role.
      </p>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {CONTAINERS.map((c) => (
          <Section key={c.name} title={c.name} actions={<span className={`text-[10px] ${ready ? "text-emerald-500" : "text-amber-500"}`}>● {ready ? "Up" : "starting"}</span>}>
            <div className="mb-2 flex flex-wrap gap-1">
              {c.daemons.map((d) => (
                <button key={d} onClick={() => select(d)} className="rounded border border-edge bg-panel-2 px-1.5 py-0.5 text-[11px] text-fg2 hover:border-accent-2 hover:text-accent-2">
                  {compName(d, v)}
                </button>
              ))}
            </div>
            <div className="text-[11px] text-muted">{c.state(live.dbs)}</div>
          </Section>
        ))}
      </div>
    </Page>
  );
}
