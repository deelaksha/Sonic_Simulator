"use client";
import type { ComponentType } from "react";
import { ExplorerPanel, ScenarioPanel } from "@/components/archsim/SidePanels";
import { ComponentInfo } from "@/components/archsim/Inspector";
import { FailuresPage, HardwareTablesPage, LogsPage, RcaPage, TimelinePage } from "./Diagnostics";
import { featurePage } from "./Features";
import { AsicPage, CpuPage, MotherboardPage, PhysicalPage, PortsPage } from "./Hardware";
import { ContainersPage, DatabasesPage, SoftwarePage, TerminalPage } from "./Software";
import { CapturePage, CountersPage, PacketFlowPage, TopologyPage, TrafficPage } from "./Traffic";
import { OverviewPage, SessionsPage } from "./Workspace";

function DemosPage() {
  return (
    <div className="h-full min-h-[400px]">
      <ScenarioPanel />
    </div>
  );
}

function DocsPage() {
  return (
    <div className="flex h-full min-h-[400px] flex-col md:flex-row">
      <div className="h-72 w-full shrink-0 border-b border-edge md:h-auto md:w-72 md:border-b-0 md:border-r">
        <ExplorerPanel />
      </div>
      <div className="min-w-0 flex-1 overflow-auto">
        <ComponentInfo />
      </div>
    </div>
  );
}

/** slug → page component (slugs are defined in lib/archsim/nav.ts) */
export const PAGE_COMPONENTS: Record<string, ComponentType> = {
  sessions: SessionsPage,
  overview: OverviewPage,
  physical: PhysicalPage,
  motherboard: MotherboardPage,
  cpu: CpuPage,
  asic: AsicPage,
  ports: PortsPage,
  software: SoftwarePage,
  terminal: TerminalPage,
  containers: ContainersPage,
  databases: DatabasesPage,
  topology: TopologyPage,
  traffic: TrafficPage,
  capture: CapturePage,
  "packet-flow": PacketFlowPage,
  counters: CountersPage,
  ...Object.fromEntries(["vlan", "l2", "l3", "acl", "qos", "sflow", "lldp", "vxlan", "mclag"].map((id) => [id, featurePage(id)])),
  timeline: TimelinePage,
  logs: LogsPage,
  "hardware-tables": HardwareTablesPage,
  failures: FailuresPage,
  rca: RcaPage,
  demos: DemosPage,
  docs: DocsPage,
};
