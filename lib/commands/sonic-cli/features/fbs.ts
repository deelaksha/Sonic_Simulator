/**
 * FBS (Flow-Based Services) modal behaviour (KLISH qos_fbs.xml). Config is
 * delegated to the tested `config fbs ...` Click commands
 * (lib/commands/sonic/fbs.ts); forwarding policies are enforced on routed
 * traffic by lib/protocols/pbr.ts, which also renders the shows.
 *
 *   configure-view:
 *     class-map <name> match-type fields [match-all]   → configure-fields-classifier-view
 *     policy-map <name> type <qos|forwarding|monitoring> → configure-policy-view
 *     no class-map <name> / no policy-map <name>
 *   configure-fields-classifier-view:
 *     match source-address|destination-address ip <cidr> | host <ip>
 *     match source-address|destination-address ipv6|mac ..., ethertype, dei, ecn, tcp-flags, icmp-type|icmp-code
 *     match ip protocol <0-255|tcp|udp|icmp|icmpv6>, match dscp <0-63|name>, match vlan <id>, match pcp <0-7|name>
 *     match l4-port source|destination eq <port> | range <begin> <end>
 *     no match ..., description <text>
 *   configure-acl-classifier-view (class-map <name> match-type acl):
 *     match access-group ip|ipv6|mac <acl> / no match access-group: packets the ACL permits
 *   configure-policy-view:
 *     class <name> [priority <n>]  → configure-<type>-flow-view;  no class <name>; description
 *   configure-forwarding-flow-view:
 *     set ip next-hop <ip> [vrf <name>] [priority <n>] | set interface <if>|null [priority <n>]
 *     no set ip next-hop <ip> | no set interface <if>|null; description
 *   configure-if-view / -vlan-view / -lag-view:
 *     service-policy type <t> <in|out> <policy> / no service-policy type <t> <in|out>
 *   enable-view:
 *     show class-map [<name>] | show policy-map [<name> | type <t>]
 *     show service-policy interface <if> [type <t>] | summary [interface <if>] | policy-map <name> [interface <if>]
 *     clear counters service-policy [interface <if> | policy-map <name>]
 */
import { err, muted, line, OutputLine } from "../../types";
import { registerModal } from "../registry";
import { subViewFrame } from "../../../sonic/grammar";
import { AclState, DSCP, FLAG_ORDER, PCP } from "../../../protocols/acl-rules";
import { featureState, peekFeatureState } from "../../../models/feature-state";
import type { FbsState } from "../../sonic/fbs";
import { Device } from "../../../models/device";
import {
  renderClassMaps,
  renderPolicyMaps,
  renderServicePolicy,
  renderServicePolicySummary,
  clearServicePolicyCounters,
} from "../../../protocols/pbr";

const DIRECTIONS = ["in", "out"];
const USAGE = err("% Usage: service-policy type <type> <in|out> <policy>");

/** Keep only error lines of a delegated Click command (KLISH config is silent on success). */
const errorsOnly = (out: OutputLine[]) => out.filter((o) => o.kind === "error");

/** "Ethernet 4" / "Ethernet4" / "PortChannel 1" → interface name; returns [name, tokens consumed]. */
function ifName(toks: string[]): [string, number] {
  if (toks[0] && /^[A-Za-z]+$/.test(toks[0]) && toks[1] && /^\d+(\/\d+)*$/.test(toks[1])) return [`${toks[0]}${toks[1]}`, 2];
  return [toks[0] ?? "", toks[0] ? 1 : 0];
}

const fbs = (dev: Device) => featureState<FbsState>(dev, "fbs", () => ({ classifiers: [], policies: [], bindings: [] }));

registerModal({
  id: "fbs",
  views: ["configure-view", "configure-if-view", "configure-vlan-view", "configure-lag-view"],
  keywords: ["service-policy", "policy-map", "class-map"],
  run({ view, head, isNo, args, ifname, ctx, delegate }) {
    if (view === "configure-view") {
      if (head === "policy-map") {
        if (!args[0]) return { output: [err("% policy-map name required.")] };
        if (isNo) return { output: delegate(`config fbs policy del ${args[0]}`) };
        if (args[1]?.toLowerCase() !== "type" || !args[2]) return { output: [err("% Usage: policy-map <name> type <qos|forwarding|monitoring>")] };
        const e = errorsOnly(delegate(`config fbs policy add ${args[0]} ${args[2].toLowerCase()}`));
        return e.length ? { output: e } : { output: [], enter: subViewFrame("configure-policy-view", args[0]) };
      }
      if (head === "class-map") {
        if (!args[0]) return { output: [err("% class-map name required.")] };
        if (isNo) return { output: delegate(`config fbs classifier del ${args[0]}`) };
        const kind = args[2]?.toLowerCase();
        if (args[1]?.toLowerCase() !== "match-type" || (kind !== "fields" && kind !== "acl")) return null; // copp: features/copp.ts
        const e = errorsOnly(delegate(`config fbs classifier add ${args[0]}${kind === "acl" ? " acl" : ""}`));
        return e.length ? { output: e } : { output: [], enter: subViewFrame(`configure-${kind}-classifier-view`, args[0]) };
      }
      return null; // switch/global service-policy binds to "Switch", not modelled here
    }

    // Interface-family views: service-policy bind / unbind.
    if (head !== "service-policy") return null;
    const iface = ifname ?? "";
    if (args[0]?.toLowerCase() !== "type") return { output: [USAGE] };
    const type = args[1]?.toLowerCase();
    const dir = args[2]?.toLowerCase() ?? "";
    if (!type || !DIRECTIONS.includes(dir)) return { output: [USAGE] };

    if (isNo) {
      // KLISH omits the policy name here; resolve it from the stored binding.
      const st = peekFeatureState<FbsState>(ctx.device, "fbs");
      const bound = st
        ? st.bindings.find((b) => b.iface === iface && b.direction === dir && st.policies.find((p) => p.name === b.policy)?.type === type)
        : undefined;
      if (!bound) return { output: [muted(`${iface}: no ${type} service-policy bound ${dir} (no-op)`)] };
      return { output: delegate(`config fbs unbind ${bound.policy} ${iface} ${dir}`) };
    }

    const policy = args[3];
    if (!policy) return { output: [USAGE] };
    return { output: delegate(`config fbs bind ${policy} ${iface} ${dir}`) };
  },
});

const PROTO: Record<string, string> = { tcp: "6", udp: "17", icmp: "1", icmpv6: "58" };
const ECN = ["non-ect", "ect-1", "ect-0", "ce"];

/** `match ...` tokens (after "match") → Click field + value (undefined: none typed); null = another criterion. */
function parseMatch(a: string[]): { field: string; value?: string } | null {
  const k = a.map((t) => t.toLowerCase());
  const [kind, t1] = k;
  if (kind === "access-group") return { field: "acl", value: a[2] && `${t1}:${a[2]}` };
  if (kind === "source-address" || kind === "destination-address") {
    if (!["ip", "ipv6", "mac"].includes(t1)) return null;
    const field = `${kind === "source-address" ? "src" : "dst"}-${t1}`;
    if (a[2] === undefined) return { field };
    const host = { ip: "/32", ipv6: "/128" }[t1] ?? "";
    if (k[2] === "host") return { field, value: `${a[3]}${host}` };
    return { field, value: t1 === "mac" ? `${a[2]}/${a[3]}` : a[2] };
  }
  if (kind === "ip" && t1 === "protocol") return { field: "ip-protocol", value: PROTO[k[2]] ?? a[2] };
  if (kind === "l4-port") {
    if (t1 !== "source" && t1 !== "destination") return null;
    const field = t1 === "source" ? "src-port" : "dst-port";
    if (a[2] === undefined) return { field };
    return { field, value: k[2] === "range" ? `${a[3]}-${a[4]}` : a[3] };
  }
  if (kind === "tcp-flags") {
    let val = 0;
    let mask = 0;
    for (const t of k.slice(1)) {
      const i = FLAG_ORDER.indexOf(t.replace(/^not-/, ""));
      if (i < 0) return null;
      const bit = 1 << i;
      mask |= bit;
      if (!t.startsWith("not-")) val |= bit;
    }
    return { field: kind, value: mask ? `${val}/${mask}` : undefined };
  }
  if (kind === "dscp") return { field: kind, value: t1 === undefined ? undefined : String(DSCP[t1] ?? t1) };
  if (kind === "pcp") return { field: kind, value: t1 === undefined ? undefined : String(PCP[t1] ?? t1) };
  if (kind === "ecn") return { field: kind, value: t1 === undefined ? undefined : String(ECN.indexOf(t1)) };
  if (["vlan", "ethertype", "dei", "icmp-type", "icmp-code"].includes(kind)) return { field: kind, value: a[1] };
  return null;
}

registerModal({
  id: "fbs-classifier",
  views: ["configure-fields-classifier-view", "configure-acl-classifier-view"],
  keywords: ["match", "description"],
  run({ head, isNo, args, viewctx, ctx, delegate }) {
    const name = viewctx ?? "";
    if (head === "description") {
      const c = fbs(ctx.device).classifiers.find((x) => x.name === name);
      if (c) c.description = isNo ? undefined : args.join(" ");
      return { output: [] };
    }
    const m = parseMatch(args);
    if (!m) return null; // the dispatcher prints the klish error
    if (isNo) return { output: errorsOnly(delegate(`config fbs classifier no-match ${name} ${m.field}`)) };
    if (m.value === undefined) return null;
    const e = errorsOnly(delegate(`config fbs classifier match ${name} ${m.field} ${m.value}`));
    if (e.length) return { output: e };
    if (m.field === "acl" && !peekFeatureState<AclState>(ctx.device, "acl")?.tables.some((t) => t.name === args[2])) {
      return { output: [muted(`(simulator) access-list ${args[2]} does not exist: this class matches no packet until you create it`)] };
    }
    if (m.field.endsWith("ipv6") || m.value.startsWith("ipv6:")) return { output: [muted("(simulator) saved, but not simulated: service policies only see routed IPv4 packets, so this class never matches")] };
    return { output: [] };
  },
});

registerModal({
  id: "fbs-policy",
  views: ["configure-policy-view"],
  keywords: ["class", "description"],
  run({ head, isNo, args, viewctx, ctx, delegate }) {
    const policy = viewctx ?? "";
    const p = fbs(ctx.device).policies.find((x) => x.name === policy);
    if (head === "description") {
      if (p) p.description = isNo ? undefined : args.join(" ");
      return { output: [] };
    }
    const cls = args[0];
    if (!cls) return { output: [err("% class name required.")] };
    if (isNo) return { output: errorsOnly(delegate(`config fbs policy flow del ${policy} ${cls}`)) };
    const pi = args.findIndex((t) => t.toLowerCase() === "priority");
    const existing = p?.flows.find((f) => f.classifier === cls);
    const prio = pi >= 0 ? args[pi + 1] : String(existing?.priority ?? 0);
    if (!fbs(ctx.device).classifiers.some((c) => c.name === cls)) return { output: [err(`% Error: Classifier ${cls} not found`)] };
    const e = errorsOnly(delegate(`config fbs policy flow add ${policy} ${cls} ${prio}`));
    if (e.length) return { output: e };
    return { output: [], enter: subViewFrame(`configure-${p?.type ?? "qos"}-flow-view`, `${policy} ${cls}`) };
  },
});

registerModal({
  id: "fbs-forwarding-flow",
  views: ["configure-forwarding-flow-view"],
  keywords: ["set", "description"],
  run({ head, isNo, args, viewctx, ctx, delegate }) {
    const [policy, cls] = (viewctx ?? "").split(" "); // "<policy> <class>" (frames use "|" as separator)
    if (head === "description") {
      const f = fbs(ctx.device).policies.find((x) => x.name === policy)?.flows.find((x) => x.classifier === cls);
      if (f) f.description = isNo ? undefined : args.join(" ");
      return { output: [] };
    }
    const k = args.map((t) => t.toLowerCase());
    let action: string;
    let target: string;
    let rest: string[];
    if (k[0] === "ip" && k[1] === "next-hop" && args[2]) {
      action = "set-ip-nexthop";
      target = args[2];
      rest = args.slice(3);
    } else if (k[0] === "interface" && args[1]) {
      action = "set-interface";
      const [n, used] = k[1] === "null" ? ["null", 1] : ifName(args.slice(1));
      target = n;
      rest = args.slice(1 + used);
    } else {
      return null; // next-hop groups, replication groups, IPv6 next hops, ars: saved only
    }
    if (isNo) return { output: errorsOnly(delegate(`config fbs policy flow no-action ${policy} ${cls} ${action} ${target}`)) };
    const opts: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i].toLowerCase();
      if ((t === "priority" || t === "vrf") && rest[i + 1] && !(t === "vrf" && rest[i + 1].toLowerCase() === "default")) opts.push(t, rest[i + 1]);
      if (t === "priority" || t === "vrf") i++;
    }
    return { output: errorsOnly(delegate(`config fbs policy flow action ${policy} ${cls} ${action} ${target} ${opts.join(" ")}`.trim())) };
  },
});

/** `interface <if...>` option anywhere in the tokens. */
function ifOpt(args: string[]): string | undefined {
  const i = args.findIndex((t) => t.toLowerCase() === "interface");
  return i >= 0 ? ifName(args.slice(i + 1))[0] || undefined : undefined;
}

function typeOpt(args: string[]): string | undefined {
  const i = args.findIndex((t) => t.toLowerCase() === "type");
  return i >= 0 ? args[i + 1]?.toLowerCase() : undefined;
}

const lines = (t: string[]) => ({ output: t.map((s) => line(s)) });

registerModal({
  id: "fbs-show",
  views: ["enable-view"],
  keywords: ["show", "clear"],
  run({ head, args, ctx }) {
    const k = args.map((t) => t.toLowerCase());
    const dev = ctx.device;
    if (head === "clear") {
      if (k[0] !== "counters" || k[1] !== "service-policy") return null;
      const pi = k.indexOf("policy-map");
      clearServicePolicyCounters(dev, { iface: ifOpt(args.slice(2)), policy: pi >= 0 ? args[pi + 1] : undefined });
      return { output: [] };
    }
    if (k[0] === "class-map") return lines(renderClassMaps(dev, k[1] === "match-type" ? undefined : args[1]));
    if (k[0] === "policy-map") return lines(renderPolicyMaps(dev, k[1] === "type" ? undefined : args[1], typeOpt(args)));
    if (k[0] !== "service-policy") return null;
    if (k[1] === "summary") return lines(renderServicePolicySummary(dev, ifOpt(args.slice(2))));
    if (k[1] === "interface") return lines(renderServicePolicy(dev, { iface: ifName(args.slice(2))[0], type: typeOpt(args) }));
    if (k[1] === "policy-map" && args[2]) return lines(renderServicePolicy(dev, { policy: args[2], iface: ifOpt(args.slice(3)) }));
    return null;
  },
});
