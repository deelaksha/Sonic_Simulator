/**
 * "Why is my lab not working?" — turns a saved topology-lab session into a report:
 * the topology, every device's configuration, what was typed, what fails, why, and
 * whether the cause is the lab's configuration or the simulator itself.
 *
 * Pure: it works on a copy of the network, so it can run in the browser or in an
 * API route. Used by app/api/diagnose and components/shell/DiagnoseDialog.
 */
import "../commands/sonic-cli/features";
import { NetworkState } from "../models/topology";
import { Device, isHost, isSwitch } from "../models/device";
import { NetInterface } from "../models/interface";
import { sameSubnet } from "../models/ip";
import { vrfOf } from "../models/vrf";
import { Simulation } from "../engine";
import { execute, CommandContext } from "../commands";
import { runSonicCli } from "../commands/sonic-cli";
import { cpRunningLines } from "../commands/sonic-cli/config-plane";
import { isGrammarLoaded, isKnownCommand } from "../sonic/grammar";
import { deviceOfTerminal } from "../store/terminal-id";
import { bgpVrfNames, getBgpConfig } from "../protocols/bgp";
import { peekBgpRuntime } from "../protocols/bgp-daemon";
import { areaType as ospfAreaType, ospfConfig, ospfConfiguredVrfs, ospfInterfaces } from "../protocols/ospf-config";
import { ospfRuntime } from "../protocols/ospf-daemon";
import type { TerminalLine } from "../store/lab-store";
import { stpDisabled } from "../protocols/stp-daemon";
import { l2Reach, walkPath, Problem } from "./path";
import { redact } from "./redact";

/** Where the fault is. "simulator" = our code; "unclear" = could not be decided. */
export type Blame = "configuration" | "simulator" | "unclear";
export type Severity = "error" | "warning" | "info";

export interface Finding extends Problem {
  blame: Blame;
  severity: Severity;
  evidence: string[];
}

export interface PingCheck {
  from: string;
  to: string;
  target: string;
  ok: boolean;
  /** Typed by the user (as opposed to checked automatically). */
  typed: boolean;
}

export interface CommandRecord {
  device: string;
  prompt: string;
  command: string;
  output: string[];
  failed: boolean;
}

export interface Report {
  sessionId?: string;
  name: string;
  savedAt?: string;
  verdict: "no-problem-found" | Blame | "configuration-and-simulator";
  summary: string;
  topology: {
    devices: { name: string; type: string; power: string; interfaces: string[]; gateway?: string }[];
    links: string[];
  };
  findings: Finding[];
  pings: PingCheck[];
  /** Automatic ping pairs left out to keep the report small. */
  pingsSkipped: number;
  configurations: Record<string, string>;
  state: Record<string, string>;
  recentCommands: CommandRecord[];
}

export interface LabInput {
  id?: string;
  name?: string;
  updatedAt?: number;
  network: NetworkState;
  terminals?: Record<string, TerminalLine[]>;
}

const MAX_PINGS = 60;
const MAX_COMMANDS_PER_DEVICE = 25;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// --- terminal history --------------------------------------------------------

const PROMPT = /^(\S*[#$>])\s*(.*)$/;

function readCommands(lab: LabInput): CommandRecord[] {
  const out: CommandRecord[] = [];
  for (const [id, lines] of Object.entries(lab.terminals ?? {})) {
    const device = lab.network.devices[deviceOfTerminal(id)]?.name;
    if (!device) continue;
    const mine: CommandRecord[] = [];
    for (const l of lines) {
      if (l.kind === "input") {
        const m = PROMPT.exec(l.text);
        const command = (m ? m[2] : l.text).trim();
        if (command && !/(\?|\^C)$/.test(command)) mine.push({ device, prompt: m?.[1] ?? "", command, output: [], failed: false });
        else mine.push({ device, prompt: "", command: "", output: [], failed: false }); // help / Ctrl+C: swallow its output
      } else if (mine.length) {
        const c = mine[mine.length - 1];
        c.output.push(l.text);
        if (l.lineKind === "error") c.failed = true;
      }
    }
    out.push(...mine.filter((c) => c.command).slice(-MAX_COMMANDS_PER_DEVICE));
  }
  return out;
}

const CRASH = /Cannot (read|set) propert|is not a function|is not iterable|is not defined|Maximum call stack|Invalid array length|Cannot convert undefined/;
const VIEWS: [string, string][] = [
  ["enable-view", "exec mode (type `end` first)"],
  ["configure-view", "configuration mode (type `configure terminal` first)"],
  ["configure-if-view", "interface mode (type `interface Ethernet<n>` first)"],
  ["configure-vlan-view", "VLAN interface mode (type `interface Vlan <id>` first)"],
];

function commandFinding(c: CommandRecord): Finding | undefined {
  const text = c.output.join("\n");
  const evidence = [`${c.device}: ${c.prompt} ${c.command}`, ...c.output.slice(0, 4).map((l) => `    ${l}`)];
  const f = (blame: Blame, severity: Severity, title: string, why: string, fix: string): Finding => ({ device: c.device, blame, severity, title, why, fix, evidence });

  if (CRASH.test(text)) return f("simulator", "error", `\`${c.command}\` crashed inside the simulator`, "The command handler threw a JavaScript error instead of answering. A wrong command would give a normal error message.", "Nothing to change in your lab. Send the prompt at the end of this report so the simulator can be fixed.");
  if (/not simulated|not supported in th(e|is) simulator/.test(text)) return f("simulator", "warning", `\`${c.command}\` is not simulated`, "It is a real SONiC command, but the simulator does not implement it (fully).", "Your command is fine. Use another command for the same information, or ask for this one to be added.");
  if (!c.failed) return undefined;
  if (/Unrecognized command|Invalid input detected at "\^"/.test(text)) {
    const other = isGrammarLoaded() ? VIEWS.find(([v]) => isKnownCommand(v, c.command)) : undefined;
    return other
      ? f("configuration", "info", `\`${c.command}\` was typed in the wrong mode`, `The command exists, but not at the prompt ${c.prompt}`, `Use it in ${other[1]}.`)
      : f("configuration", "info", `\`${c.command}\` is not a recognised command`, "It is not in the SONiC command list at this prompt. Most often this is a typo or a command from another vendor.", "Type `?` to see what is available here.");
  }
  if (/command not found/.test(text)) return f("configuration", "info", `\`${c.command}\` was not found`, "It is not a command on this device's shell. On switches, SONiC CLI commands need `sonic-cli` first.", "Check the spelling, or type `help`.");
  if (/^(sudo\s+)?ping6?\b/.test(c.command)) return undefined; // covered by the ping checks
  return f("configuration", "info", `\`${c.command}\` was rejected`, c.output.find((l) => l.trim()) ?? "The command returned an error.", "Correct the command using the message above.");
}

// --- pings --------------------------------------------------------------------

interface PingJob {
  from: Device;
  dst: string;
  typed: boolean;
  vrf?: string;
}

const serviceIps = (d: Device) => d.interfaces.filter((i) => !i.management && i.adminState === "up").flatMap((i) => i.ipv4.map((a) => ({ ...a, iface: i })));

function pingJobs(net: NetworkState, commands: CommandRecord[]): { jobs: PingJob[]; skipped: number } {
  const devices = Object.values(net.devices);
  const jobs = new Map<string, PingJob>();
  const add = (j: PingJob) => {
    if (!j.typed && serviceIps(j.from).some((a) => a.address === j.dst)) return; // its own address
    const k = `${j.from.id}|${j.dst}|${j.vrf ?? ""}`;
    if (!jobs.has(k)) jobs.set(k, j);
  };
  for (const c of commands) {
    if (!/^(sudo\s+)?ping\b/.test(c.command)) continue;
    const words = c.command.split(/\s+/);
    const dst = words.find((w) => IPV4.test(w));
    const from = devices.find((d) => d.name === c.device);
    const vrfAt = words.findIndex((w) => w === "vrf");
    if (dst && from) add({ from, dst, typed: true, ...(vrfAt > 0 ? { vrf: words[vrfAt + 1] } : {}) });
  }
  const typed = jobs.size;
  const hosts = devices.filter((d) => isHost(d.type));
  for (const a of hosts) {
    for (const b of hosts) {
      const ip = b.id > a.id ? serviceIps(b)[0] : undefined;
      if (ip) add({ from: a, dst: ip.address, typed: false });
    }
    if (a.config.defaultGateway) add({ from: a, dst: a.config.defaultGateway, typed: false });
  }
  // Network devices: every neighbour that shares a subnet.
  const infra = devices.filter((d) => !isHost(d.type));
  for (const a of infra)
    for (const b of infra) {
      if (b.id <= a.id) continue;
      for (const x of serviceIps(a))
        for (const y of serviceIps(b)) {
          const vrf = vrfOf(a, x.iface);
          if (x.address !== y.address && sameSubnet(x.address, y.address, x.prefix) && vrf === vrfOf(b, y.iface)) add({ from: a, dst: y.address, typed: false, ...(vrf === "default" ? {} : { vrf }) });
        }
    }
  const all = [...jobs.values()];
  const keep = Math.max(MAX_PINGS, typed);
  return { jobs: all.slice(0, keep), skipped: Math.max(0, all.length - keep) };
}

/** Engine messages that name a configured feature as the reason for the loss. */
const FEATURE_DROPS: [RegExp, string][] = [
  [/ACL \S+ .*denied|by acl/i, "An access list (ACL) denies this traffic. Check the rules and their order, and where the ACL is bound."],
  [/storm-control/i, "Storm control is dropping the traffic. Raise or remove the limit on that port."],
  [/dhcp-snooping|source-guard/i, "DHCP snooping / IP source guard is dropping the traffic. Trust the port or add a binding."],
  [/CoPP|policer/i, "The control-plane policer (CoPP) drops packets addressed to the switch. Raise the CIR/CBS of that trap group."],
  [/service-policy|policy next hop/i, "A service policy (policy-based forwarding) sends the traffic away or drops it."],
  [/MACsec/, "MACsec does not let this frame pass. Compare the CAK, the CKN and the cipher of the profile on both ends of the link (`show macsec`)."],
  [/\(srv6\)|SRv6/i, "The SRv6 tunnel does not carry this packet. Check the SIDs on the far switch, the segment list of the route, and the route to the SID."],
  [/no active member|LAG member not collecting/i, "The PortChannel has no working member. Check LACP on both ends of the bundle."],
];

/** Features that rewrite or redirect packets in ways walkPath does not follow. */
const REWRITES: [string, string][] = [["nat", "NAT"], ["_nat", "NAT"], ["cp_mclag", "MC-LAG"], ["vrrp", "VRRP"], ["cp_sag", "anycast gateways"], ["fbs", "flow-based services"], ["_fbs", "flow-based services"]];
const unverifiedFeatures = (net: NetworkState) => [...new Set(Object.values(net.devices).flatMap((d) => REWRITES.filter(([id]) => d.config.features?.[id] !== undefined).map(([, name]) => name)))];

/** A host without a gateway is often meant to stay in its own subnet: only a note unless the user pinged it. */
const isolatedByDesign = (net: NetworkState, p: Problem) => {
  const d = Object.values(net.devices).find((x) => x.name === p.device);
  return !!d && isHost(d.type) && !d.config.defaultGateway && / has no route to /.test(p.title);
};

function judgePing(net: NetworkState, job: PingJob): { ok: boolean; finding?: Finding } {
  const head = `${job.from.name} → ${job.dst}${job.vrf ? ` (VRF ${job.vrf})` : ""}`;
  const severity: Severity = job.typed ? "error" : "warning";
  const copy = structuredClone(net);
  const sim = new Simulation(copy, { wallBase: Date.now() });
  let received: number;
  try {
    received = sim.runPing(job.from.id, job.dst, { count: 2, vrf: job.vrf }).received;
  } catch (e) {
    return { ok: false, finding: { device: job.from.name, blame: "simulator", severity: "error", title: `The packet engine crashed on ping ${head}`, why: `The simulator threw "${(e as Error).message}" while forwarding the packet. No configuration should be able to cause this.`, fix: "Nothing to change in your lab. Send the prompt at the end of this report.", evidence: ((e as Error).stack ?? "").split("\n").slice(0, 6) } };
  }
  if (received > 0) return { ok: true };

  const drops = sim.events.filter((e) => e.type === "FRAME_DROPPED" || e.type === "ICMP_UNREACHABLE" || e.type === "ICMP_TIME_EXCEEDED").map((e) => e.message);
  const loop = drops.map((m) => /layer-2 loop in VLAN (\d+)/.exec(m)).find(Boolean);
  const evidence = [`ping ${head}: no reply`, ...new Set(drops)].slice(0, 6);
  const found = (blame: Blame, p: Problem): { ok: boolean; finding: Finding } => ({ ok: false, finding: { ...p, blame, severity: severity === "warning" && isolatedByDesign(net, p) ? "info" : severity, evidence } });

  const forward = walkPath(net, job.from, job.dst, job.vrf);
  if (forward.problem) return found("configuration", forward.problem);

  // The request can get there; can the reply get back?
  const target = Object.values(net.devices).find((d) => d.interfaces.some((i) => i.ipv4.some((a) => a.address === job.dst)));
  const sentFrom = sim.events.find((e) => e.frame?.icmp?.type === "echo-request" && e.deviceId === job.from.id)?.frame?.ipv4?.srcIp ?? serviceIps(job.from)[0]?.address;
  const back = target && sentFrom ? walkPath(net, target, sentFrom, vrfOf(target, target.interfaces.find((i) => i.ipv4.some((a) => a.address === job.dst)))) : undefined;
  if (back?.problem) return found("configuration", { ...back.problem, why: `The request reaches ${target!.name}, but the reply cannot come back. ${back.problem.why}` });

  for (const [re, why] of FEATURE_DROPS) {
    const hit = drops.find((m) => re.test(m));
    if (hit) return found("configuration", { device: hit.split(/[: ]/)[0], title: `Traffic is blocked: ${hit}`, why, fix: "Change that rule or policy, then ping again." });
  }
  if (loop) {
    const off = Object.values(net.devices).filter((d) => isSwitch(d.type) && stpDisabled(d, Number(loop[1]))).map((d) => d.name);
    return found("configuration", { device: off[0] ?? job.from.name, title: `A layer-2 loop in VLAN ${loop[1]}`, why: `Broadcasts go round between the switches for ever, and the hosts' MAC addresses are learned on the wrong ports. ${off.length ? `Spanning tree is off on ${off.join(", ")}` : "No spanning tree port blocks the ring"}.`, fix: "Run spanning tree on every switch of the ring (`spanning-tree mode rapid-pvst`), or remove one link of it." });
  }
  if (forward.overlay || back?.overlay)
    return found("unclear", { device: job.from.name, title: `ping ${head} fails across a VXLAN overlay`, why: "The underlay path looks fine. This checker does not verify VXLAN/EVPN settings, so the cause could be a VNI map, a VTEP address or the simulator.", fix: "Compare the VLAN-VNI maps, VTEP source addresses and `show vxlan tunnel` on both ends." });
  if (drops.some((m) => /STP port in BLOCKING/.test(m)))
    return found("unclear", { device: job.from.name, title: `ping ${head} fails while spanning tree blocks a port`, why: "Addresses, VLANs and routes are fine, but a spanning-tree blocked port dropped frames on the way.", fix: "Check `show spanning-tree` and wait for it to converge; a blocked port is normal only if another path exists." });

  const features = unverifiedFeatures(net);
  if (features.length)
    return found("unclear", { device: job.from.name, title: `ping ${head} fails in a lab that uses ${features.join(", ")}`, why: `Cables, VLANs, addresses and routes allow the traffic, but this checker does not verify ${features.join(", ")}. The cause could be those settings or the simulator.`, fix: `Check the ${features.join(" / ")} configuration first; the dropped-packet messages below show where the packet was lost.` });

  return found("simulator", { device: job.from.name, title: `ping ${head} fails although the configuration is correct`, why: "An independent check of the cables, VLANs, addresses, routes and ARP entries finds a working path in both directions, and no configured feature reported dropping the packet. The packet engine still loses it.", fix: "Nothing obvious to change in your lab. Send the prompt at the end of this report so the simulator can be checked." });
}

// --- static configuration checks -----------------------------------------------

function configFindings(net: NetworkState): Finding[] {
  const out: Finding[] = [];
  const devices = Object.values(net.devices);
  const add = (severity: Severity, blame: Blame, device: string, title: string, why: string, fix: string, evidence: string[] = []) => out.push({ severity, blame, device, title, why, fix, evidence });

  for (const c of net.connections) {
    const a = net.devices[c.a.deviceId];
    const b = net.devices[c.b.deviceId];
    const ai = a?.interfaces.find((i) => i.id === c.a.interfaceId);
    const bi = b?.interfaces.find((i) => i.id === c.b.interfaceId);
    if (!a || !b || !ai || !bi) {
      add("error", "simulator", a?.name ?? b?.name ?? "?", "A cable is attached to something that no longer exists", `Cable ${c.id} points at ${a ? "" : "a deleted device"}${a && b && (!ai || !bi) ? "a missing interface" : ""}. Deleting a device or port should remove its cables.`, "Delete and redraw the cable; report this to have the simulator fixed.");
      continue;
    }
    const down = [[a, ai], [b, bi]].find(([, i]) => (i as NetInterface).adminState !== "up") as [Device, NetInterface] | undefined;
    if (down) add("warning", "configuration", down[0].name, `${down[0].name} ${down[1].name} is shut down`, `The cable ${a.name} ${ai.name} ↔ ${b.name} ${bi.name} is plugged in, but ${down[1].name} is administratively down (or was disabled by a protection feature).`, isSwitch(down[0].type) ? `On ${down[0].name}: interface ${down[1].name} → no shutdown` : `On ${down[0].name}: ip link set ${down[1].name} up`);
  }

  // The same address twice in one broadcast domain.
  const seen = new Map<string, { d: Device; i: NetInterface }>();
  for (const d of devices)
    for (const i of d.interfaces)
      for (const a of i.ipv4) {
        const first = seen.get(a.address);
        if (!first) seen.set(a.address, { d, i });
        else if (first.d.id !== d.id && l2Reach(net, d, i).l3.has(`${first.d.id}|${first.i.id}`))
          add("error", "configuration", d.name, `Duplicate address ${a.address}`, `${first.d.name} ${first.i.name} and ${d.name} ${i.name} are on the same network and both use ${a.address}, so ARP answers come from either one.`, `Give one of them a different address.`);
      }

  for (const d of devices) {
    const gw = d.config.defaultGateway;
    if (isHost(d.type) && gw && d.interfaces.some((i) => i.ipv4.length) && !d.interfaces.some((i) => i.ipv4.some((a) => sameSubnet(a.address, gw, a.prefix))))
      add("error", "configuration", d.name, `${d.name}'s default gateway is outside its subnet`, `The gateway is ${gw}, but ${d.name} has ${d.interfaces.flatMap((i) => i.ipv4.map((a) => `${a.address}/${a.prefix}`)).join(", ") || "no address"}. A gateway must be directly reachable.`, `Set the gateway to an address inside ${d.name}'s subnet.`);
  }
  return [...out, ...bgpFindings(net), ...ospfFindings(net)];
}

function bgpFindings(net: NetworkState): Finding[] {
  const out: Finding[] = [];
  const devices = Object.values(net.devices);
  for (const d of devices)
    for (const vrf of new Set(["default", ...bgpVrfNames(d)])) {
      const cfg = getBgpConfig(d, vrf);
      if (!cfg?.localAs) continue;
      for (const nb of cfg.neighbors) {
        if (!IPV4.test(nb.peer)) continue;
        const rt = peekBgpRuntime(d, vrf)?.peers[nb.peer];
        if (rt?.state === "Established") continue;
        const peer = devices.find((x) => x.id !== d.id && x.interfaces.some((i) => i.ipv4.some((a) => a.address === nb.peer)));
        const pVrf = peer && vrfOf(peer, peer.interfaces.find((i) => i.ipv4.some((a) => a.address === nb.peer)));
        const pCfg = peer && getBgpConfig(peer, pVrf);
        const mine = new Set(d.interfaces.flatMap((i) => i.ipv4.map((a) => a.address)));
        const reverse = pCfg?.neighbors.find((x) => mine.has(x.peer));
        const path = walkPath(net, d, nb.peer, vrf).problem;
        const evidence = [`${d.name}: neighbor ${nb.peer} state ${rt?.state ?? "not started"}${rt?.lastReset ? `, last reset: ${rt.lastReset.reason}` : ""}`];
        const add = (blame: Blame, why: string, fix: string) => out.push({ device: d.name, severity: "warning", blame, title: `BGP session ${d.name} → ${nb.peer} is not established`, why, fix, evidence });

        if (nb.shutdown || reverse?.shutdown) add("configuration", `The neighbor is shut down on ${nb.shutdown ? d.name : peer!.name}.`, "Remove `shutdown` from the neighbor.");
        else if (path) add("configuration", `${d.name} cannot reach ${nb.peer}: ${path.title}. ${path.why}`, path.fix);
        else if (!peer) add("configuration", `No device in the topology has the address ${nb.peer}.`, "Correct the neighbor address.");
        else if (!pCfg?.localAs) add("configuration", `${peer.name} has no BGP configured${pVrf === "default" ? "" : ` in VRF ${pVrf}`}.`, `Configure router bgp on ${peer.name}.`);
        else if (nb.remoteAs === undefined) add("configuration", "The neighbor has no remote-as.", `On ${d.name}: neighbor ${nb.peer} → remote-as ${pCfg.localAs}`);
        else if (nb.asType === "external" ? pCfg.localAs === cfg.localAs : nb.remoteAs !== pCfg.localAs) add("configuration", `${d.name} expects AS ${nb.asType ?? nb.remoteAs}, but ${peer.name} is AS ${pCfg.localAs}.`, `On ${d.name}: neighbor ${nb.peer} → remote-as ${pCfg.localAs}`);
        else if (!reverse) add("configuration", `${peer.name} has no neighbor statement for any address of ${d.name}.`, `Add ${d.name} as a neighbor (remote-as ${cfg.localAs}) on ${peer.name}. With Loopback peering, also set update-source.`);
        else if (reverse.asType === "external" ? pCfg.localAs === cfg.localAs : reverse.remoteAs !== cfg.localAs) add("configuration", `${peer.name} expects AS ${reverse.asType ?? reverse.remoteAs ?? "(none)"} from ${d.name}, which is AS ${cfg.localAs}.`, `On ${peer.name}: neighbor ${reverse.peer} → remote-as ${cfg.localAs}`);
        else add("unclear", "Addresses, AS numbers and the path look right on both sides. The session may still be coming up (connect retry is 30 s), or update-source / ebgp-multihop / an ACL on TCP 179 is wrong.", "Wait a minute and check `show bgp ipv4 unicast summary`. If nothing changes, this may be a simulator problem.");
      }
    }
  return out;
}

function ospfFindings(net: NetworkState): Finding[] {
  const specs = Object.values(net.devices).flatMap((d) =>
    ospfConfiguredVrfs(d).flatMap((vrf) => ospfInterfaces(d, ospfConfig(d, vrf)!, vrf).map((s) => ({ d, vrf, s }))),
  );
  const areaType = (area: string, e: (typeof specs)[number]) => ospfAreaType(ospfConfig(e.d, e.vrf)!, area);
  const out: Finding[] = [];
  for (let x = 0; x < specs.length; x++)
    for (let y = x + 1; y < specs.length; y++) {
      const [a, b] = [specs[x], specs[y]];
      if (a.d.id === b.d.id || a.s.type === "loopback" || b.s.type === "loopback" || (a.s.passive && b.s.passive)) continue;
      if (!a.s.up || !b.s.up || !l2Reach(net, a.d, a.s.iface).l3.has(`${b.d.id}|${b.s.iface.id}`)) continue;
      const nbr = ospfRuntime(a.d, a.vrf)?.oifs.find((o) => o.ifId === a.s.iface.id)?.nbrs.find((n) => n.ip === b.s.ip);
      if (nbr && (nbr.state === "Full" || nbr.state === "2-Way")) continue;
      const passive = a.s.passive ? a : b.s.passive ? b : undefined;
      const why = passive
        ? `${passive.d.name} ${passive.s.iface.name} is a passive interface, so it sends no Hellos.`
        : !sameSubnet(a.s.ip, b.s.ip, a.s.prefix) || a.s.prefix !== b.s.prefix
          ? `The two ends are in different subnets (${a.s.ip}/${a.s.prefix} and ${b.s.ip}/${b.s.prefix}).`
          : a.s.area !== b.s.area
            ? `The areas differ: ${a.d.name} uses area ${a.s.area}, ${b.d.name} uses area ${b.s.area}.`
            : a.s.hello !== b.s.hello || a.s.dead !== b.s.dead
              ? `The timers differ: ${a.d.name} hello/dead ${a.s.hello}/${a.s.dead}, ${b.d.name} ${b.s.hello}/${b.s.dead}.`
              : areaType(a.s.area, a) !== areaType(b.s.area, b)
                ? `Area ${a.s.area} is ${areaType(a.s.area, a) ?? "a normal area"} on ${a.d.name} but ${areaType(b.s.area, b) ?? "a normal area"} on ${b.d.name}.`
                : undefined;
      out.push({
        device: a.d.name,
        severity: "warning",
        blame: why ? "configuration" : "unclear",
        title: `OSPF is not up between ${a.d.name} and ${b.d.name}`,
        why: why ?? "Area, area type, timers and subnet match. The adjacency may still be forming (up to 40 s), or the authentication differs.",
        fix: why ? "Make the setting the same on both ends of the link." : "Wait a minute and check `show ip ospf neighbor`. If nothing changes, this may be a simulator problem.",
        evidence: [`${a.d.name} ${a.s.iface.name} ↔ ${b.d.name} ${b.s.iface.name}: ${nbr?.state ?? "no neighbor"}`],
      });
    }
  return out;
}

// --- device configuration and state ----------------------------------------------

/** Output of one command, run on a copy of the lab. */
function runOn(net: NetworkState, deviceId: string, cmd: string, klish: boolean): string {
  const copy = structuredClone(net);
  const ctx: CommandContext = {
    device: copy.devices[deviceId],
    network: copy,
    captures: [],
    runSim: (fn) => {
      const sim = new Simulation(copy, { wallBase: Date.now() });
      return { value: fn(sim), events: sim.events };
    },
  };
  try {
    return (klish ? runSonicCli(cmd, ["exec"], ctx) : execute(cmd, ctx)).output.map((l) => l.text).join("\n");
  } catch (e) {
    return `(the simulator failed to run this: ${(e as Error).message})`;
  }
}

const showAll = (net: NetworkState, d: Device, cmds: string[], klish: boolean) => cmds.map((c) => `$ ${c}\n${runOn(net, d.id, c, klish)}`).join("\n\n");

const describeIface = (i: NetInterface) =>
  `${i.name} ${i.adminState}/${i.operState}` +
  (i.ipv4.length ? ` ${i.ipv4.map((a) => `${a.address}/${a.prefix}`).join(", ")}` : "") +
  (i.ipv6.length ? ` ${i.ipv6.map((a) => `${a.address}/${a.prefix}`).join(", ")}` : "");

// --- the report --------------------------------------------------------------------

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function diagnose(lab: LabInput): Report {
  const net = lab.network;
  const devices = Object.values(net.devices);
  const commands = readCommands(lab);
  const { jobs, skipped } = pingJobs(net, commands);

  const findings: Finding[] = [];
  /** Same cause reported once, with every symptom as evidence. */
  const merge = (f: Finding) => {
    const same = findings.find((x) => x.device === f.device && x.title === f.title && x.blame === f.blame);
    if (!same) return void findings.push(f);
    same.evidence = [...new Set([...same.evidence, ...f.evidence])].slice(0, 12);
    if (RANK[f.severity] < RANK[same.severity]) same.severity = f.severity;
  };

  const pings: PingCheck[] = jobs.map((job) => {
    const r = judgePing(net, job);
    if (r.finding) merge(r.finding);
    const to = devices.find((d) => d.interfaces.some((i) => i.ipv4.some((a) => a.address === job.dst)))?.name ?? "unknown";
    return { from: job.from.name, to, target: job.dst, ok: r.ok, typed: job.typed };
  });
  configFindings(net).forEach(merge);
  for (const c of commands) {
    const f = commandFinding(c);
    if (f) merge(f);
  }
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);

  const report: Report = {
    sessionId: lab.id,
    name: lab.name ?? "Untitled lab",
    savedAt: lab.updatedAt ? new Date(lab.updatedAt).toISOString() : undefined,
    ...verdictOf(findings),
    topology: {
      devices: devices.map((d) => ({
        name: d.name,
        type: d.type,
        power: d.state,
        interfaces: d.interfaces.filter((i) => i.connectedTo || i.ipv4.length || i.ipv6.length || i.logical || net.connections.some((c) => [c.a, c.b].some((e) => e.deviceId === d.id && e.interfaceId === i.id))).map(describeIface),
        gateway: d.config.defaultGateway,
      })),
      links: net.connections.map((c) => [c.a, c.b].map((e) => `${net.devices[e.deviceId]?.name ?? "?"} ${net.devices[e.deviceId]?.interfaces.find((i) => i.id === e.interfaceId)?.name ?? "?"}`).join(" ↔ ") + (c.state === "up" ? "" : " (down)")),
    },
    findings,
    pings,
    pingsSkipped: skipped,
    configurations: Object.fromEntries(
      devices.map((d) => {
        if (!isSwitch(d.type)) return [d.name, showAll(net, d, ["ip addr", "ip route"], false)];
        const stored = cpRunningLines(d).filter((l) => !/^router-|^bfd-/.test(l.ctx));
        return [d.name, showAll(net, d, ["show running-configuration"], true) + (stored.length ? `\n\n! Accepted and stored, but may have no effect on packets in the simulator:\n${stored.map((l) => `! [${l.ctx}] ${l.line}`).join("\n")}` : "")];
      }),
    ),
    state: Object.fromEntries(
      devices.filter((d) => !isHost(d.type)).map((d) => [d.name, isSwitch(d.type) ? showAll(net, d, ["show interface status", "show ip interfaces", "show Vlan", "show ip route", "show mac address-table", "show ip arp"], true) : showAll(net, d, ["ip neigh"], false)]),
    ),
    recentCommands: commands.map((c) => ({ ...c, output: c.output.length > 12 ? [...c.output.slice(0, 12), `… ${c.output.length - 12} more lines`] : c.output })),
  };
  return redact(report);
}

function verdictOf(findings: Finding[]): Pick<Report, "verdict" | "summary"> {
  // Judge by the most serious level present; "info" entries are notes, not faults.
  const top = findings.filter((f) => f.severity !== "info" && f.severity === findings[0].severity);
  if (!top.length) return { verdict: "no-problem-found", summary: "Every check passed: no configuration fault and no sign of a simulator fault in this saved session." };
  const has = (b: Blame) => top.some((f) => f.blame === b);
  const first = (b: Blame) => top.find((f) => f.blame === b)!;
  if (has("simulator") && has("configuration")) return { verdict: "configuration-and-simulator", summary: `There is a configuration fault (${first("configuration").title}) and a separate problem on the simulator's side (${first("simulator").title}).` };
  if (has("configuration")) return { verdict: "configuration", summary: `The lab's configuration is the cause: ${first("configuration").title}. ${first("configuration").why}` };
  if (has("simulator")) return { verdict: "simulator", summary: `The lab's configuration looks right; the simulator is the likely cause: ${first("simulator").title}. ${first("simulator").why}` };
  return { verdict: "unclear", summary: `Something is wrong, but the cause could not be decided: ${top[0].title}. ${top[0].why}` };
}
