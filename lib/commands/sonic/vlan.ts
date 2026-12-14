/**
 * VLAN SONiC feature module (task §22, §54). Reference implementation other
 * feature modules follow. Commands are traceable to vlan.txt in the catalog.
 *
 *   config vlan add <id>              show vlan brief
 *   config vlan del <id>             show vlan
 *   config vlan member add [-u] <id> <port>
 *   config vlan member del <id> <port>
 *   config vlan proxy_arp <id> <enabled|disabled>
 */
import { CommandContext, CommandResult, OutputLine, line, err, muted } from "../types";
import { SonicCmd, SonicFeatureModule, positional } from "./types";
import { isSwitch } from "../../models/device";
import { isLinkLocal6 } from "../../models/ipv6";
import { gridTable } from "./sflow";
import { addVlan, delVlan, addMember, delMember, listVlans, vlanMembers } from "../../models/vlan-ops";

function needSwitch(ctx: CommandContext, what: string): OutputLine | null {
  return isSwitch(ctx.device.type) ? null : err(`${what}: ${ctx.device.name} is not a switch`);
}

function parseId(tok: string | undefined): number {
  return Number(tok);
}

const config: SonicCmd[] = [
  {
    path: ["vlan", "add"],
    summary: "Create a VLAN",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "config vlan add");
      if (guard) return { output: [guard] };
      const id = parseId(positional(args)[0]);
      if (!id) return { output: [err("Usage: config vlan add <vlan-id>")] };
      const r = addVlan(ctx.device, id);
      return { output: r.ok ? [muted(`VLAN ${id} added`)] : [err(r.error!)] };
    },
  },
  {
    path: ["vlan", "del"],
    summary: "Delete a VLAN",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "config vlan del");
      if (guard) return { output: [guard] };
      const id = parseId(positional(args)[0]);
      if (!id) return { output: [err("Usage: config vlan del <vlan-id>")] };
      const r = delVlan(ctx.device, id);
      return { output: r.ok ? [muted(`VLAN ${id} deleted`)] : [err(r.error!)] };
    },
  },
  {
    path: ["vlan", "member", "add"],
    summary: "Add a port to a VLAN (tagged by default, -u for untagged/access)",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "config vlan member add");
      if (guard) return { output: [guard] };
      const untagged = args.includes("-u") || args.includes("--untagged");
      const pos = positional(args);
      const id = parseId(pos[0]);
      const port = pos[1];
      if (!id || !port) return { output: [err("Usage: config vlan member add [-u] <vlan-id> <port>")] };
      const r = addMember(ctx.device, id, port, !untagged);
      return {
        output: r.ok
          ? [muted(`${port} ${untagged ? "untagged (access)" : "tagged (trunk)"} in VLAN ${id}`)]
          : [err(r.error!)],
      };
    },
  },
  {
    path: ["vlan", "member", "del"],
    summary: "Remove a port from a VLAN",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "config vlan member del");
      if (guard) return { output: [guard] };
      const pos = positional(args);
      const id = parseId(pos[0]);
      const port = pos[1];
      if (!id || !port) return { output: [err("Usage: config vlan member del <vlan-id> <port>")] };
      const r = delMember(ctx.device, id, port);
      return { output: r.ok ? [muted(`${port} removed from VLAN ${id}`)] : [err(r.error!)] };
    },
  },
  {
    path: ["vlan", "proxy_arp"],
    summary: "Configure proxy ARP for a VLAN [enabled|disabled]",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "config vlan proxy_arp");
      if (guard) return { output: [guard] };
      const [vid, mode] = positional(args);
      if (!vid || (mode !== "enabled" && mode !== "disabled")) return { output: [err("Usage: config vlan proxy_arp <vid> <enabled|disabled>")] };
      const svi = ctx.device.interfaces.find((i) => i.name === `Vlan${vid}`);
      if (!svi) return { output: [err(`Error: Interface Vlan${vid} does not exist`)] };
      svi.proxyArp = mode === "enabled" || undefined;
      return { output: [line("Proxy ARP setting saved to ConfigDB")] };
    },
  },
];

/** show/vlan.py VlanBrief.COLUMNS, plus a hint when there is nothing to show. */
function renderVlanBrief(ctx: CommandContext): OutputLine[] {
  const vlans = [...listVlans(ctx.device)].sort((a, b) => a.id - b.id);
  if (vlans.length === 0) return [muted("No VLANs configured")];
  const rows = vlans.map((v) => {
    const svi = ctx.device.interfaces.find((i) => i.name === `Vlan${v.id}`);
    const members = vlanMembers(ctx.device, v.id);
    return [
      String(v.id),
      svi ? [...svi.ipv4, ...svi.ipv6.filter((a) => !isLinkLocal6(a.address))].map((a) => `${a.address}/${a.prefix}`).join("\n") : "",
      members.map((m) => m.port).join("\n"),
      members.map((m) => (m.tagged ? "tagged" : "untagged")).join("\n"),
      svi?.proxyArp ? "enabled" : "disabled",
      "disabled", // VLAN_INTERFACE static_anycast_gateway: a Click-only field; KLISH anycast addresses are in the SAG table
    ];
  });
  return gridTable(["VLAN ID", "IP Address", "Ports", "Port Tagging", "Proxy ARP", "Static Anycast Gateway"], rows).map((t) => line(t));
}

const show: SonicCmd[] = [
  { path: ["vlan", "brief"], summary: "Show VLAN membership table", run: (_a, ctx) => ({ output: renderVlanBrief(ctx) }) },
  {
    path: ["vlan"],
    summary: "Show VLANs (optionally one VLAN id)",
    run(args, ctx): CommandResult {
      const guard = needSwitch(ctx, "show vlan");
      if (guard) return { output: [guard] };
      const id = parseId(positional(args)[0]);
      if (id) {
        if (!listVlans(ctx.device).some((v) => v.id === id)) return { output: [muted(`Vlan${id} absent`)] };
        const members = vlanMembers(ctx.device, id);
        const out = [line(`VLAN ${id} (Vlan${id})`)];
        if (members.length === 0) out.push(muted("  no members"));
        for (const m of members) out.push(line(`  ${m.port}  ${m.tagged ? "tagged" : "untagged"}`));
        return { output: out };
      }
      return { output: renderVlanBrief(ctx) };
    },
  },
];

export const vlanModule: SonicFeatureModule = { id: "vlan", config, show };
