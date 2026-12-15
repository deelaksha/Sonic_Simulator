/**
 * ip (spec §18). Reads and writes the SAME device state the GUI uses, so
 * `ip addr add` / `ip link set` / `ip route add` mutate the one network model
 * and are immediately visible everywhere (spec §60, §61).
 *
 * Supported:
 *   ip addr [show]                       ip addr add <cidr> dev <if>
 *   ip link [show]                       ip addr del <cidr> dev <if>
 *                                        ip addr flush dev <if>
 *   ip route [show]                      ip link set <if> up|down
 *   ip neigh [show]                      ip route add <cidr|default> via <gw> [dev <if>]
 *                                        ip route del <cidr|default>
 */
import { MTU_MAX, MTU_MIN, mtuOf } from "../models/mtu";
import { isPermanent, addStaticArp, deleteArp } from "../protocols/arp";
import { isValidMac, isUnicast, normalizeMac } from "../models/mac";
import { CommandHandler, CommandContext, CommandResult, OutputLine, line, err, muted } from "./types";
import { Device, findInterface, interfaceByName } from "../models/device";
import { NetInterface } from "../models/interface";
import { Route, isSelectedRoute } from "../models/route";
import { broadcastAddress, isValidIpv4, isValidPrefix, networkAddress, unusableHostAddress } from "../models/ip";
import { rebuildConnectedRoutes } from "../models/factory";
import { refreshLink } from "../models/topology";
import { markStatic } from "../models/auto-dhcp";
import { renderIp6Addr, renderIp6Route } from "../protocols/radv-daemon";
import { addGlobal6, ensureLinkLocal, syncConnected6 } from "../protocols/ipv6";
import { contains6, isLinkLocal6, isValidIpv6, isValidPrefix6, networkAddress6, normalizeIpv6 } from "../models/ipv6";
import { PMTU_STATE } from "../protocols/ipv4";
import { renderMaddr } from "../protocols/mcast-host";

// ---- formatting shared with other commands ----

export function formatRouteLine(device: Device, r: Route): string {
  const iface = findInterface(device, r.interfaceId);
  const dev = iface ? `dev ${iface.name}` : "";
  if (r.type === "default") return `default via ${r.nextHop} ${dev}`.trim();
  if (r.type === "connected") {
    const src = iface?.ipv4[0]?.address;
    return `${r.destination}/${r.prefix} ${dev} proto kernel scope link${src ? ` src ${src}` : ""}`.trim();
  }
  return `${r.destination}/${r.prefix} via ${r.nextHop} ${dev}`.trim();
}

function showAddr(device: Device, withAddr: boolean, args: string[] = []): OutputLine[] {
  const only = args[args[0] === "dev" ? 1 : 0];
  if (only && !device.interfaces.some((i) => i.name === only)) return [err(`Device "${only}" does not exist.`)];
  const out: OutputLine[] = [];
  device.interfaces.forEach((iface, idx) => {
    if (only && iface.name !== only) return;
    const flags = ["BROADCAST", "MULTICAST"];
    if (iface.adminState === "up") flags.push("UP");
    if (iface.operState === "up") flags.push("LOWER_UP");
    else if (iface.adminState === "up") flags.unshift("NO-CARRIER"); // as iproute2: up, but no link
    out.push(line(`${idx + 1}: ${iface.name}: <${flags.join(",")}> mtu ${mtuOf(device, iface)} state ${iface.operState.toUpperCase()}`));
    out.push(muted(`    link/ether ${iface.mac} brd ff:ff:ff:ff:ff:ff`));
    if (withAddr) {
      for (const a of iface.ipv4) {
        out.push(line(`    inet ${a.address}/${a.prefix} brd ${broadcastAddress(a.address, a.prefix)} scope global ${iface.name}`));
      }
    }
  });
  return out;
}

function showRoute(device: Device): OutputLine[] {
  if (device.routingTable.length === 0) return [muted("(no routes)")];
  // default routes last, longest prefix first — mirrors typical `ip route` output
  // zebra gives the kernel only the selected route of a prefix; an IS-IS route to a connected prefix stays in the RIB.
  const sorted = device.routingTable.filter((r) => r.type !== "isis" || isSelectedRoute(device.routingTable, r)).sort((a, b) => b.prefix - a.prefix);
  return sorted.map((r) => line(formatRouteLine(device, r)));
}

function showNeigh(device: Device): OutputLine[] {
  if (device.arpTable.length === 0) return [muted("(neighbour table empty)")];
  return device.arpTable.map((e) => {
    const iface = findInterface(device, e.interfaceId);
    const dev = iface ? `dev ${iface.name}` : "";
    if (e.state === "incomplete") return line(`${e.ip} ${dev}  INCOMPLETE`);
    const state = isPermanent(device, e.ip, e.interfaceId) ? "PERMANENT" : e.state.toUpperCase();
    return line(`${e.ip} ${dev} lladdr ${e.mac.toLowerCase()} ${state}`);
  });
}

// ---- mutating sub-commands ----

function parseCidr(token: string): { address: string; prefix: number } | null {
  const [addr, p] = token.split("/");
  const prefix = Number(p);
  if (!isValidIpv4(addr) || !isValidPrefix(prefix)) return null;
  return { address: addr, prefix };
}

function requireIface(ctx: CommandContext, args: string[]): NetInterface | OutputLine {
  const i = args.indexOf("dev");
  const name = i >= 0 ? args[i + 1] : undefined;
  if (!name) return err("ip: missing 'dev <interface>'");
  const iface = interfaceByName(ctx.device, name);
  if (!iface) return err(`ip: interface "${name}" not found on ${ctx.device.name}`);
  return iface;
}

function addrAdd(ctx: CommandContext, args: string[]): CommandResult {
  const cidr = args.find((a) => a.includes("/"));
  if (!cidr) return { output: [err("Usage: ip addr add <ip>/<prefix> dev <iface>")] };
  const parsed = parseCidr(cidr);
  if (!parsed) return { output: [err(`ip: invalid address "${cidr}"`)] };
  const iface = requireIface(ctx, args);
  if (!("id" in iface)) return { output: [iface] };
  if (iface.ipv4.some((a) => a.address === parsed.address)) {
    return { output: [err(`ip: address ${parsed.address} already assigned`)] };
  }
  iface.ipv4.push(parsed);
  markStatic(ctx.device, iface.id); // set by hand: automatic DHCP leaves this port alone
  rebuildConnectedRoutes(ctx.device);
  const odd = unusableHostAddress(parsed.address, parsed.prefix); // Linux takes it all the same
  return { output: [muted(`added ${parsed.address}/${parsed.prefix} to ${iface.name}`), ...(odd ? [muted(`(simulator) ${odd}`)] : [])] };
}

function addrDel(ctx: CommandContext, args: string[]): CommandResult {
  const cidr = args.find((a) => a.includes("/"));
  if (!cidr) return { output: [err("Usage: ip addr del <ip>/<prefix> dev <iface>")] };
  const parsed = parseCidr(cidr);
  if (!parsed) return { output: [err(`ip: invalid address "${cidr}"`)] };
  const iface = requireIface(ctx, args);
  if (!("id" in iface)) return { output: [iface] };
  iface.ipv4 = iface.ipv4.filter((a) => a.address !== parsed.address);
  rebuildConnectedRoutes(ctx.device);
  return { output: [muted(`removed ${parsed.address}/${parsed.prefix} from ${iface.name}`)] };
}

/** `ip -6 addr add|del <addr>/<len> dev <if>`: a static IPv6 address (before the link-local). */
function addr6(ctx: CommandContext, args: string[], add: boolean): CommandResult {
  const cidr = args.find((a) => a.includes("/"));
  const [addr, len] = (cidr ?? "").split("/");
  if (!cidr || !isValidIpv6(addr) || !isValidPrefix6(Number(len))) return { output: [err(`Usage: ip -6 addr ${add ? "add" : "del"} <ipv6>/<prefix> dev <iface>`)] };
  const iface = requireIface(ctx, args);
  if (!("id" in iface)) return { output: [iface] };
  const key = normalizeIpv6(addr);
  if (add) {
    if (!addGlobal6(iface, key, Number(len))) return { output: [err("RTNETLINK answers: File exists")] };
    ensureLinkLocal(iface);
  } else {
    if (!iface.ipv6.some((a) => normalizeIpv6(a.address) === key)) return { output: [err("RTNETLINK answers: Cannot assign requested address")] };
    iface.ipv6 = iface.ipv6.filter((a) => normalizeIpv6(a.address) !== key);
  }
  syncConnected6(ctx.device);
  return { output: [] };
}

/** `ip -6 route add|del <default|prefix> via <gw> [dev <if>]` (a link-local gateway needs dev). */
function route6(ctx: CommandContext, args: string[], add: boolean): CommandResult {
  const dest = args[0];
  const gw = args[args.indexOf("via") + 1];
  const devName = args.includes("dev") ? args[args.indexOf("dev") + 1] : undefined;
  const [a, l] = dest === "default" ? ["::", "0"] : (dest ?? "").split("/");
  if (!dest || !isValidIpv6(a) || !isValidPrefix6(Number(l)) || !args.includes("via") || !gw || !isValidIpv6(gw)) {
    return { output: [err(`Usage: ip -6 route ${add ? "add" : "del"} <prefix|default> via <ipv6> [dev <iface>]`)] };
  }
  const destination = networkAddress6(a, Number(l));
  const prefix = Number(l);
  const nh = normalizeIpv6(gw);
  const table = (ctx.device.routingTable6 ??= []);
  const same = (r: Route) => r.type === "static" && r.destination === destination && r.prefix === prefix && r.nextHop === nh;
  if (!add) {
    if (!table.some(same)) return { output: [err("RTNETLINK answers: No such process")] };
    ctx.device.routingTable6 = table.filter((r) => !same(r));
    return { output: [] };
  }
  const iface = devName
    ? interfaceByName(ctx.device, devName)
    : ctx.device.interfaces.find((i) => i.ipv6.some((x) => !isLinkLocal6(x.address) && contains6(networkAddress6(x.address, x.prefix), x.prefix, nh)));
  if (!iface) return { output: [err(devName ? `Cannot find device "${devName}"` : "RTNETLINK answers: No route to host")] };
  if (table.some(same)) return { output: [err("RTNETLINK answers: File exists")] };
  table.push({ destination, prefix, nextHop: nh, interfaceId: iface.id, type: "static", metric: 1024, installedAtMs: Date.now() });
  return { output: [] };
}

/**
 * `ip addr flush dev <if>` (iproute2 ipaddress.c ipaddr_flush, silent on
 * success): every IPv4 address of the interface goes, and with them the kernel
 * drops the routes through it — the default route included.
 */
function addrFlush(ctx: CommandContext, args: string[]): CommandResult {
  const name = args[0] === "dev" ? args[1] : args[0];
  if (!name) return { output: [err("Flush requires arguments.")] };
  const iface = interfaceByName(ctx.device, name);
  if (!iface) return { output: [err(`Device "${name}" does not exist.`)] };
  iface.ipv4 = [];
  ctx.device.routingTable = ctx.device.routingTable.filter((r) => r.interfaceId !== iface.id);
  const gw = ctx.device.config.defaultGateway;
  if (gw && !ctx.device.interfaces.some((i) => i.ipv4.some((a) => networkAddress(a.address, a.prefix) === networkAddress(gw, a.prefix)))) {
    ctx.device.config.defaultGateway = undefined;
  }
  rebuildConnectedRoutes(ctx.device);
  return { output: [] };
}

function linkSet(ctx: CommandContext, args: string[]): CommandResult {
  if (args.length === 0) {
    return { output: [err("Usage: ip link set [dev] <iface> [up|down] [mtu <bytes>] [address <mac>]")] };
  }
  let i = 0;
  if (args[i] === "dev") i++;
  const name = args[i++];
  const iface = name ? interfaceByName(ctx.device, name) : undefined;
  if (!iface) return { output: [err(`ip: interface "${name}" not found`)] };

  const msgs: string[] = [];
  while (i < args.length) {
    const token = args[i++];
    if (token === "up" || token === "down") {
      iface.adminState = token;
      // Carrier is lost or found on both ends of the cable: the switch port goes down too.
      for (const id of refreshLink(ctx.network, ctx.device.id, iface.id)) rebuildConnectedRoutes(ctx.network.devices[id] ?? ctx.device);
      msgs.push(`${iface.name} set ${token}`);
    } else if (token === "mtu") {
      const mtu = Number(args[i++]);
      if (!Number.isInteger(mtu) || mtu < MTU_MIN || mtu > MTU_MAX) return { output: [err(`Error: mtu ${mtu < MTU_MIN ? "less than device minimum" : "greater than device maximum"}.`)] };
      iface.mtu = mtu;
      msgs.push(`${iface.name} mtu set to ${mtu}`);
    } else if (token === "address" || token === "addr") {
      const mac = args[i++];
      if (!mac || !isValidMac(mac) || !isUnicast(mac)) {
        return { output: [err(`ip link: invalid unicast MAC address "${mac ?? ""}"`)] };
      }
      iface.mac = normalizeMac(mac);
      msgs.push(`${iface.name} mac set to ${iface.mac}`);
    } else {
      return { output: [err(`ip link set: unknown parameter "${token}"`)] };
    }
  }

  if (msgs.length === 0) {
    return { output: [err("Usage: ip link set [dev] <iface> [up|down] [mtu <bytes>] [address <mac>]")] };
  }

  rebuildConnectedRoutes(ctx.device);
  return { output: msgs.map((m) => muted(m)) };
}

function routeAdd(ctx: CommandContext, args: string[]): CommandResult {
  const dest = args[0]; // "default" or "10.0.0.0/8"
  const viaIdx = args.indexOf("via");
  const gw = viaIdx >= 0 ? args[viaIdx + 1] : undefined;
  if (!dest || !gw || !isValidIpv4(gw)) {
    return { output: [err("Usage: ip route add <cidr|default> via <gateway> [dev <iface>]")] };
  }
  let destination = "0.0.0.0";
  let prefix = 0;
  if (dest !== "default") {
    const parsed = parseCidr(dest);
    if (!parsed) return { output: [err(`ip: invalid destination "${dest}"`)] };
    destination = networkAddress(parsed.address, parsed.prefix);
    prefix = parsed.prefix;
  }
  // Choose egress interface: explicit dev, else the one on the gateway's subnet.
  const devIdx = args.indexOf("dev");
  let iface = devIdx >= 0 ? interfaceByName(ctx.device, args[devIdx + 1]) : undefined;
  if (!iface) {
    iface = ctx.device.interfaces.find((i) =>
      i.ipv4.some((a) => networkAddress(a.address, a.prefix) === networkAddress(gw, a.prefix)),
    );
  }
  if (!iface) return { output: [err(`ip: no interface on the subnet of gateway ${gw}`)] };

  if (dest === "default") ctx.device.config.defaultGateway = gw;
  ctx.device.routingTable.push({
    destination,
    prefix,
    nextHop: gw,
    interfaceId: iface.id,
    type: dest === "default" ? "default" : "static",
    metric: 1,
  });
  return { output: [muted(`route added: ${dest} via ${gw} dev ${iface.name}`)] };
}

function routeDel(ctx: CommandContext, args: string[]): CommandResult {
  const dest = args[0];
  if (!dest) return { output: [err("Usage: ip route del <cidr|default>")] };
  if (dest === "default") {
    ctx.device.config.defaultGateway = undefined;
    ctx.device.routingTable = ctx.device.routingTable.filter((r) => r.type !== "default");
    return { output: [muted("default route removed")] };
  }
  const parsed = parseCidr(dest);
  if (!parsed) return { output: [err(`ip: invalid destination "${dest}"`)] };
  const net = networkAddress(parsed.address, parsed.prefix);
  ctx.device.routingTable = ctx.device.routingTable.filter(
    (r) => !(r.destination === net && r.prefix === parsed.prefix && r.type !== "connected"),
  );
  return { output: [muted(`route removed: ${dest}`)] };
}

function neighAddOrReplace(ctx: CommandContext, args: string[], replace = false): CommandResult {
  const ip = args[0];
  if (!ip || !isValidIpv4(ip)) {
    return { output: [err(`Usage: ip neigh ${replace ? "replace" : "add"} <ip> lladdr <mac> dev <iface>`)] };
  }
  const llIdx = args.indexOf("lladdr");
  const mac = llIdx >= 0 ? args[llIdx + 1] : undefined;
  if (!mac || !isValidMac(mac)) {
    return { output: [err(`ip neigh ${replace ? "replace" : "add"}: valid MAC required after 'lladdr'`)] };
  }
  const devIdx = args.indexOf("dev");
  const ifaceName = devIdx >= 0 ? args[devIdx + 1] : undefined;
  const iface = ifaceName ? interfaceByName(ctx.device, ifaceName) : undefined;
  if (!iface) {
    return { output: [err(`ip neigh ${replace ? "replace" : "add"}: valid interface required after 'dev'`)] };
  }
  const existing = ctx.device.arpTable.find((e) => e.ip === ip && e.interfaceId === iface.id);
  if (existing && !replace) {
    return { output: [err(`ip neigh add: entry for ${ip} already exists (use replace)`)] };
  }
  addStaticArp(ctx.device, ip, normalizeMac(mac), iface.id, Date.now());
  return { output: [muted(`ip neigh: static neighbour ${ip} is at ${normalizeMac(mac)} dev ${iface.name}`)] };
}

function neighDel(ctx: CommandContext, args: string[]): CommandResult {
  const ip = args[0];
  if (!ip || !isValidIpv4(ip)) {
    return { output: [err("Usage: ip neigh del <ip> [dev <iface>]")] };
  }
  const devName = args.includes("dev") ? args[args.indexOf("dev") + 1] : undefined;
  const iface = devName ? interfaceByName(ctx.device, devName) : undefined;
  if (devName && !iface) return { output: [err(`Cannot find device "${devName}"`)] };
  if (!ctx.device.arpTable.some((e) => e.ip === ip && (!iface || e.interfaceId === iface.id))) {
    return { output: [err(`ip neigh del: no entry found for ${ip}`)] };
  }
  deleteArp(ctx.device, ip, iface?.id);
  return { output: [muted(`ip neigh: deleted entry for ${ip}`)] };
}

function neighFlush(ctx: CommandContext, args: string[]): CommandResult {
  const devIdx = args.indexOf("dev");
  const ifaceName = devIdx >= 0 ? args[devIdx + 1] : undefined;
  if (ifaceName) {
    const iface = interfaceByName(ctx.device, ifaceName);
    if (!iface) return { output: [err(`ip neigh flush: interface "${ifaceName}" not found`)] };
    const toDelete = ctx.device.arpTable.filter((e) => e.interfaceId === iface.id && !isPermanent(ctx.device, e.ip, e.interfaceId));
    for (const e of toDelete) deleteArp(ctx.device, e.ip, e.interfaceId);
    return { output: [muted(`ip neigh: flushed ${toDelete.length} dynamic entries on ${iface.name}`)] };
  }
  const toDelete = ctx.device.arpTable.filter((e) => !isPermanent(ctx.device, e.ip, e.interfaceId));
  for (const e of toDelete) deleteArp(ctx.device, e.ip, e.interfaceId);
  return { output: [muted(`ip neigh: flushed ${toDelete.length} dynamic entries`)] };
}

export const ipCommand: CommandHandler = {
  name: "ip",
  summary: "Show / manage addresses, links, routes and neighbours",
  usage: "ip { addr | link | route | neigh } [ show | add | del | replace | flush | set ... ]",
  help: [
    "IP",
    "",
    "Usage:",
    "  ip addr [show]                 ip addr add <cidr> dev <if>",
    "  ip link [show]                 ip addr del <cidr> dev <if>",
    "                                 ip addr flush dev <if>",
    "  ip route [show]                ip link set <if> up|down|mtu <bytes>",
    "  ip neigh [show]                ip route add <cidr|default> via <gw>",
    "                                 ip route del <cidr|default>",
    "                                 ip route flush cache",
    "                                 ip neigh add <ip> lladdr <mac> dev <if>",
    "                                 ip neigh del <ip> [dev <if>]",
    "                                 ip neigh flush [dev <if>]",
    "",
    "Purpose:",
    "  Inspect and change the device's L2/L3 configuration — the same state",
    "  the GUI edits and the packet engine uses.",
  ],
  run(argv, ctx): CommandResult {
    // `ip -6 addr|route [show]` (iproute2 family flag): IPv6 views incl. SLAAC/RA state.
    if (argv[0] === "-6") {
      const o = argv[1];
      const act = argv[2];
      if ((o === "a" || o === "addr" || o === "address") && (act === "add" || act === "del" || act === "delete")) return addr6(ctx, argv.slice(3), act === "add");
      if ((o === "r" || o === "route") && (act === "add" || act === "del" || act === "delete")) return route6(ctx, argv.slice(3), act === "add");
      if (o === "a" || o === "addr" || o === "address") return { output: renderIp6Addr(ctx.device, Date.now()).map((t) => line(t)) };
      if (o === "r" || o === "route") return { output: renderIp6Route(ctx.device, Date.now()).map((t) => line(t)) };
      return { output: [err(`ip -6: only "addr" and "route" are supported`)] };
    }
    const args = argv;
    if (args[0] === "maddr") {
      const dev = args[args.indexOf("dev") + 1];
      return { output: renderMaddr(ctx.device, args.includes("dev") ? dev : undefined).map((t) => line(t)) };
    }
    const object = args[0];
    const action = args[1];
    const rest = args.slice(2);
    const isShow = !action || action === "show" || action === "list";

    switch (object) {
      case "a":
      case "addr":
      case "address":
        if (isShow) return { output: showAddr(ctx.device, true, rest) };
        if (action === "add") return addrAdd(ctx, rest);
        if (action === "del" || action === "delete") return addrDel(ctx, rest);
        if (action === "flush") return addrFlush(ctx, rest);
        return { output: [err(`ip addr: unknown action "${action}"`)] };
      case "l":
      case "link":
        if (isShow) return { output: showAddr(ctx.device, false, rest) };
        if (action === "set") return linkSet(ctx, rest);
        return { output: [err(`ip link: unknown action "${action}"`)] };
      case "r":
      case "route":
        if (isShow) return { output: showRoute(ctx.device) };
        if (action === "add") return routeAdd(ctx, rest);
        if (action === "del" || action === "delete") return routeDel(ctx, rest);
        if (action === "flush" && rest[0] === "cache") {
          // Learned path MTUs live in the route exceptions that this command drops.
          delete ctx.device.config.features?.[PMTU_STATE];
          return { output: [] };
        }
        return { output: [err(`ip route: unknown action "${action}"`)] };
      case "n":
      case "neigh":
      case "neighbour":
        if (isShow) return { output: showNeigh(ctx.device) };
        if (action === "add") return neighAddOrReplace(ctx, rest, false);
        if (action === "replace") return neighAddOrReplace(ctx, rest, true);
        if (action === "del" || action === "delete") return neighDel(ctx, rest);
        if (action === "flush") return neighFlush(ctx, rest);
        return { output: [err(`ip neigh: unknown action "${action}"`)] };
      default:
        return { output: [err(`ip: unknown object "${object ?? ""}". Try: ip addr | ip link | ip route | ip neigh`)] };
    }
  },
};
