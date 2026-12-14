import { BookA, Cloud, Clock, EthernetPort, Monitor, Network, Router, Server, ShieldCheck, type LucideIcon } from "lucide-react";
import { DeviceType } from "@/lib/models/device";

interface DeviceVisual {
  Icon: LucideIcon;
  label: string;
  accent: string;
  /** What it does, for the device library. */
  about: string;
}

const VISUALS: Record<DeviceType, DeviceVisual> = {
  pc: { Icon: Monitor, label: "PC", accent: "#3b82f6", about: "Linux host with one network card" },
  server: { Icon: Server, label: "Server", accent: "#8b5cf6", about: "Linux host for services and collectors" },
  switch: { Icon: Network, label: "SONiC switch", accent: "#06b6d4", about: "L2/L3 switch with sonic-cli and the SONiC databases" },
  router: { Icon: Router, label: "Router", accent: "#a78bfa", about: "Linux router, forwards in software" },
  firewall: { Icon: ShieldCheck, label: "Firewall", accent: "#ef4444", about: "Filters traffic between networks" },
  internet: { Icon: Cloud, label: "Internet", accent: "#22c55e", about: "Stands for everything outside your network" },
  "dns-server": { Icon: BookA, label: "DNS server", accent: "#f59e0b", about: "Answers name queries" },
  "dhcp-server": { Icon: EthernetPort, label: "DHCP server", accent: "#f59e0b", about: "Hands out IP addresses" },
  "ntp-server": { Icon: Clock, label: "NTP server", accent: "#f59e0b", about: "Serves the time" },
};

export function deviceVisual(type: DeviceType): DeviceVisual {
  return VISUALS[type];
}
