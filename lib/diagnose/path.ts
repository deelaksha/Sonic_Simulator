/**
 * An independent walk of the path a ping should take, read straight from the
 * configuration (cables, VLANs, addresses, routes). It deliberately does NOT use
 * the packet engine: if this walk says the path is fine but the engine loses the
 * packet, the engine is the suspect. If the walk stops, it says where and why.
 */
import { NetworkState, connectionFor } from "../models/topology";
import { Device, isHost, isRouter, isSwitch } from "../models/device";
import { NetInterface, ownsIp, primaryIpv4 } from "../models/interface";
import { longestPrefixMatch } from "../models/route";
import { normalizeMac } from "../models/mac";
import { vrfOf } from "../models/vrf";
import { lagOf } from "../control/hooks";
import { sviFor, sviVlanId } from "../protocols/switch";
import { ownsVipAsMaster } from "../protocols/vrrp";
import { sagGateways } from "../protocols/sag";
import { vxlanConfig } from "../protocols/vxlan";

export interface Problem {
  device: string;
  title: string;
  why: string;
  fix: string;
}

export interface Walk {
  /** Where the path breaks; undefined = the configuration is fine end to end. */
  problem?: Problem;
  hops: string[];
  /** Crosses a feature this walk does not model (VXLAN…): do not trust a clean result. */
  overlay: boolean;
}

interface Blocker extends Problem {
  /** Devices on either side of the blocked port (to keep only blockers towards the target). */
  near: string[];
}

interface L2Reach {
  /** "deviceId|interfaceId" of every L3 interface in the same broadcast domain. */
  l3: Set<string>;
  devices: Set<string>;
  blockers: Blocker[];
  overlay: boolean;
  /** "deviceId|vlan" of every switch VLAN the segment spans. */
  bridged: Set<string>;
}

const key = (d: Device, i: NetInterface) => `${d.id}|${i.id}`;
const routedPort = (i: NetInterface) => i.ipv4.length > 0;

/** Everything an L3 interface can reach without being routed. */
export function l2Reach(net: NetworkState, dev: Device, iface: NetInterface): L2Reach {
  const r: L2Reach = { l3: new Set([key(dev, iface)]), devices: new Set([dev.id]), blockers: [], overlay: false, bridged: new Set() };

  const block = (d: Device, near: string[], title: string, why: string, fix: string): void => {
    r.blockers.push({ device: d.name, near, title, why, fix });
  };

  /** A frame leaves a physical port, with an 802.1Q tag or untagged. */
  const cross = (d: Device, port: NetInterface, tag: number | null): void => {
    const conn = connectionFor(net, d.id, port.id);
    if (!conn) {
      if (d.id === dev.id) block(d, [d.id], `${d.name} ${port.name} has no cable`, `${port.name} on ${d.name} is not connected to anything.`, `Connect ${d.name} ${port.name} with a cable.`);
      return;
    }
    const far = conn.a.deviceId === d.id && conn.a.interfaceId === port.id ? conn.b : conn.a;
    const peer = net.devices[far.deviceId];
    const pIf = peer?.interfaces.find((i) => i.id === far.interfaceId);
    if (!peer || !pIf) return;
    const near = [d.id, peer.id];
    for (const [x, i] of [[d, port], [peer, pIf]] as const) {
      if (x.state === "down") return block(x, near, `${x.name} is powered off`, `${x.name} is switched off, so the link to it is dead.`, `Power ${x.name} on.`);
      if (i.adminState !== "up") return block(x, near, `${x.name} ${i.name} is shut down`, `${i.name} on ${x.name} is administratively down, so the cable ${d.name} ${port.name} ↔ ${peer.name} ${pIf.name} carries nothing.`, isSwitch(x.type) ? `On ${x.name}: configure terminal → interface ${i.name} → no shutdown` : `On ${x.name}: ip link set ${i.name} up`);
    }
    if (conn.state !== "up") return block(d, near, `Cable ${d.name} ${port.name} ↔ ${peer.name} ${pIf.name} is down`, "The link is marked down in the topology.", "Bring the link up (click the cable).");
    r.devices.add(peer.id);

    if (pIf.management || !isSwitch(peer.type)) {
      const l3 = lagOf(peer, pIf) || pIf;
      const sub = tag === null ? undefined : peer.interfaces.find((i) => i.logical && i.name.startsWith(`${pIf.name}.`) && (i.name === `${pIf.name}.${tag}` || i.vlan.accessVlan === tag));
      if (tag === null) r.l3.add(key(peer, l3));
      else if (sub) r.l3.add(key(peer, sub));
      else block(d, near, `${d.name} ${port.name} sends tagged frames to ${peer.name}`, `${d.name} ${port.name} is a trunk and tags VLAN ${tag}, but ${peer.name} ${pIf.name} expects untagged frames.`, `On ${d.name}: interface ${port.name} → switchport access Vlan ${tag} (or create sub-interface ${pIf.name}.${tag} on ${peer.name}).`);
      return;
    }
    const lag = lagOf(peer, pIf);
    if (lag === null) return block(peer, near, `${peer.name} ${pIf.name} is not active in its PortChannel`, `${pIf.name} is a PortChannel member, but LACP has not brought it up.`, `Check that both ends of the cable are members of a PortChannel with the same LACP mode.`);
    const p = lag ?? pIf;
    const sub = tag === null ? undefined : peer.interfaces.find((i) => i.logical && i.name === `${pIf.name}.${tag}`);
    if (sub) return void r.l3.add(key(peer, sub));
    if (routedPort(p)) return void r.l3.add(key(peer, p));
    if (p.vlan.mode === "access") {
      if (tag !== null) return block(peer, near, `Trunk / access mismatch between ${d.name} and ${peer.name}`, `${d.name} ${port.name} sends VLAN ${tag} tagged, but ${peer.name} ${p.name} is an access port and drops tagged frames.`, `Make both ends trunks: on ${peer.name}, interface ${p.name} → switchport trunk allowed Vlan add ${tag}`);
      return bridge(peer, p.vlan.accessVlan, pIf.id);
    }
    if (tag !== null && !p.vlan.allowedVlans.includes(tag)) return block(peer, near, `VLAN ${tag} is not allowed on ${peer.name} ${p.name}`, `${d.name} sends VLAN ${tag} over the trunk, but ${peer.name} ${p.name} only allows VLAN ${p.vlan.allowedVlans.join(", ") || "none"}.`, `On ${peer.name}: interface ${p.name} → switchport trunk allowed Vlan add ${tag}`);
    bridge(peer, tag ?? p.vlan.nativeVlan, pIf.id);
  };

  /** Flood a VLAN inside one switch. */
  const bridge = (sw: Device, vid: number, ingressId?: string): void => {
    if (vxlanConfig(sw)?.maps.some((m) => m.vlan === vid)) r.overlay = true;
    r.devices.add(sw.id);
    const k = `${sw.id}|${vid}`;
    if (r.bridged.has(k)) return;
    r.bridged.add(k);
    for (const i of sw.interfaces) {
      if (i.management) continue;
      if (i.logical) {
        if (sviVlanId(i) !== vid) continue;
        if (i.adminState === "up") r.l3.add(key(sw, i));
        else block(sw, [sw.id], `${sw.name} Vlan${vid} is shut down`, `The VLAN interface is administratively down, so ${sw.name} does not answer in VLAN ${vid}.`, `On ${sw.name}: interface Vlan ${vid} → no shutdown`);
        continue;
      }
      if (i.id === ingressId) continue;
      const conn = connectionFor(net, sw.id, i.id);
      if (!conn) continue;
      const p = lagOf(sw, i) ?? i;
      if (routedPort(p)) continue;
      const carries = p.vlan.mode === "access" ? p.vlan.accessVlan === vid : p.vlan.allowedVlans.includes(vid);
      if (carries) {
        cross(sw, i, p.vlan.mode === "access" || p.vlan.nativeVlan === vid ? null : vid);
        continue;
      }
      const far = conn.a.deviceId === sw.id && conn.a.interfaceId === i.id ? conn.b : conn.a;
      const peer = net.devices[far.deviceId];
      const near = [sw.id, far.deviceId];
      if (p.vlan.mode === "access")
        block(sw, near, `${sw.name} ${p.name} is in VLAN ${p.vlan.accessVlan}, not VLAN ${vid}`, `The traffic is in VLAN ${vid}, but the port towards ${peer?.name} is an access port in VLAN ${p.vlan.accessVlan}. Different VLANs are separate networks.`, `On ${sw.name}: interface ${p.name} → switchport access Vlan ${vid}. (Or, if the split is intended, use different subnets and route between the VLANs.)`);
      else
        block(sw, near, `VLAN ${vid} is not allowed on ${sw.name} ${p.name}`, `The trunk towards ${peer?.name} only allows VLAN ${p.vlan.allowedVlans.join(", ") || "none"}.`, `On ${sw.name}: interface ${p.name} → switchport trunk allowed Vlan add ${vid}`);
    }
  };

  const vid = isSwitch(dev.type) ? sviVlanId(iface) : null;
  const sub = iface.logical && /^(.+)\.(\d+)$/.exec(iface.name);
  if (vid !== null) bridge(dev, vid);
  else if (sub) {
    const parent = dev.interfaces.find((i) => i.name === sub[1]);
    if (parent) cross(dev, parent, iface.vlan.accessVlan > 1 ? iface.vlan.accessVlan : Number(sub[2]));
  } else if (iface.logical) {
    for (const m of dev.interfaces) if (!m.logical && lagOf(dev, m)?.id === iface.id) cross(dev, m, null);
  } else if (iface.management && !connectionFor(net, dev.id, iface.id)) {
    // Uncabled eth0 ports share one out-of-band management network.
    for (const d of Object.values(net.devices))
      for (const i of d.interfaces) if (i.management && i.adminState === "up" && !connectionFor(net, d.id, i.id)) r.l3.add(key(d, i));
  } else cross(dev, iface, null);
  return r;
}

const virtualOwner = (net: NetworkState, d: Device, ip: string) => ownsVipAsMaster(net, d, ip) || sagGateways(d).some((g) => g.ip === ip);

/** Follow the routing tables from `src` to `dstIp`, checking each layer-2 segment on the way. */
export function walkPath(net: NetworkState, src: Device, dstIp: string, startVrf = "default"): Walk {
  const hops: string[] = [];
  const devices = Object.values(net.devices);
  let overlay = false;
  let cur = src;
  let vrf = startVrf;
  const stop = (problem: Problem): Walk => ({ problem, hops, overlay });

  for (let n = 0; n < 16; n++) {
    if (cur.interfaces.some((i) => ownsIp(i, dstIp)) || virtualOwner(net, cur, dstIp)) return { hops, overlay };
    if (n > 0 && !isRouter(cur.type) && !isSwitch(cur.type))
      return stop({ device: cur.name, title: `${cur.name} does not route traffic`, why: `The packet for ${dstIp} was sent to ${cur.name}, but it is an end host and does not forward packets for others.`, fix: `Point the route / default gateway at a router or a switch VLAN interface instead of ${cur.name}.` });

    const m = longestPrefixMatch(cur.routingTable, dstIp, vrf);
    if (!m) {
      const own = cur.interfaces.map(primaryIpv4).find(Boolean);
      if (isHost(cur.type) && !own)
        return stop({ device: cur.name, title: `${cur.name} has no IP address`, why: `${cur.name} cannot send IP traffic without an address.`, fix: `Give ${cur.name} an IP address in the Inspector, or on its terminal: dhclient ${cur.interfaces[0]?.name} (if there is a DHCP server), or ip addr add <address>/<length> dev ${cur.interfaces[0]?.name}` });
      if (isHost(cur.type))
        return stop({ device: cur.name, title: `${cur.name} has no route to ${dstIp}`, why: cur.config.defaultGateway ? `${cur.name}'s default gateway ${cur.config.defaultGateway} is not inside any subnet configured on ${cur.name}, so the default route is not installed.` : `${dstIp} is outside ${cur.name}'s own subnet and no default gateway is configured.`, fix: `Set the default gateway of ${cur.name} to the router / VLAN interface address in ${own!.address}/${own!.prefix}.` });
      return stop({ device: cur.name, title: `${cur.name} has no route to ${dstIp}`, why: `No entry in ${cur.name}'s routing table${vrf === "default" ? "" : ` (VRF ${vrf})`} covers ${dstIp}.`, fix: `Add a static route on ${cur.name} (ip route <network>/<length> <next-hop>) or advertise the network with OSPF/BGP. If this is the way back, the reply is what gets lost.` });
    }
    const out = cur.interfaces.find((i) => i.id === m.route.interfaceId);
    if (!out) return stop({ device: cur.name, title: `${cur.name}: the route to ${dstIp} has no output interface`, why: `The matching route ${m.route.destination}/${m.route.prefix} points at an interface that does not exist (for example a null / blackhole route).`, fix: `Correct or remove the route on ${cur.name}.` });
    if (out.adminState !== "up") return stop({ device: cur.name, title: `${cur.name} ${out.name} is shut down`, why: `The route to ${dstIp} leaves through ${out.name}, which is administratively down.`, fix: isSwitch(cur.type) ? `On ${cur.name}: interface ${out.name} → no shutdown` : `On ${cur.name}: ip link set ${out.name} up` });

    const nh = m.nextHopIp;
    hops.push(`${cur.name} → ${nh === dstIp ? dstIp : `${dstIp} via ${nh}`} out ${out.name}`);
    const reach = l2Reach(net, cur, out);
    overlay ||= reach.overlay;

    const owners = devices.flatMap((d) => d.interfaces.filter((i) => ownsIp(i, nh)).map((i) => ({ d, i })));
    const hits = owners.filter(({ d, i }) => reach.l3.has(key(d, i)));
    const hit = hits[0];
    const twin = hits.find(({ d }) => d.id !== hit.d.id);
    if (twin) return stop({ device: twin.d.name, title: `Duplicate address ${nh}`, why: `${hit.d.name} ${hit.i.name} and ${twin.d.name} ${twin.i.name} are on the same network and both use ${nh}, so ARP answers come from either one.`, fix: "Give one of them a different address." });
    const virt = hit ? undefined : devices.find((d) => d.id !== cur.id && reach.devices.has(d.id) && virtualOwner(net, d, nh));
    // In VLAN 1 without a Vlan1 interface, a switch answers for any of its own addresses.
    const cpu = hit || virt ? undefined : owners.find(({ d }) => d.id !== cur.id && reach.bridged.has(`${d.id}|1`) && !sviFor(d, 1));
    const next = hit?.d ?? virt ?? cpu?.d;
    if (!next) {
      if (overlay) return { hops, overlay };
      if (!owners.length)
        return stop({ device: cur.name, title: `No device has the address ${nh}`, why: nh === dstIp ? `Nothing in this topology is configured with ${dstIp}, so ARP gets no answer.` : `${cur.name} sends traffic for ${dstIp} to gateway ${nh}, but no device is configured with ${nh}.`, fix: nh === dstIp ? `Check the address, or configure ${dstIp} on the intended device.` : `Configure ${nh} on the router / VLAN interface that should be the gateway, or correct the gateway on ${cur.name}.` });
      const target = owners.find(({ d }) => d.id !== cur.id) ?? owners[0];
      const back = l2Reach(net, target.d, target.i);
      const b = [...reach.blockers.filter((x) => x.near.some((id) => back.devices.has(id))), ...back.blockers.filter((x) => x.near.some((id) => reach.devices.has(id)))][0] ?? reach.blockers[0] ?? back.blockers[0];
      if (b) return stop({ device: b.device, title: b.title, why: `${b.why} So ${cur.name} cannot reach ${nh} (${target.d.name}) at layer 2.`, fix: b.fix });
      return stop({ device: cur.name, title: `${cur.name} and ${target.d.name} are not on the same network`, why: `${cur.name} looks for ${nh} directly on ${out.name}, but ${target.d.name} ${target.i.name} is not connected to that network segment.`, fix: "Check the cabling, or correct the IP addresses / subnet masks so that only directly connected devices share a subnet." });
    }
    if (hit) {
      const arp = cur.arpTable.find((e) => e.ip === nh && e.interfaceId === out.id && e.state !== "incomplete");
      if (arp && arp.mac && normalizeMac(arp.mac) !== normalizeMac(hit.i.mac) && !virtualOwner(net, hit.d, nh))
        return stop({ device: cur.name, title: `${cur.name} has a wrong ARP entry for ${nh}`, why: `${cur.name} maps ${nh} to ${arp.mac}, but ${hit.d.name} ${hit.i.name} has ${hit.i.mac}.`, fix: `On ${cur.name}: remove the entry (ip neigh del ${nh} dev ${out.name}) and ping again.` });
    }
    cur = next;
    vrf = hit ? vrfOf(cur, hit.i) : "default";
  }
  return stop({ device: src.name, title: `Routing loop towards ${dstIp}`, why: `The routing tables send the packet in circles: ${hops.slice(0, 5).join("; ")} …`, fix: "Correct the static routes / route preferences on the devices listed so each one points closer to the destination." });
}
