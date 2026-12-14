/**
 * ASIC_DB objects of features that orchagent programs straight from CONFIG_DB / APPL_DB:
 *   ACL_TABLE, ACL_ENTRY, ACL_COUNTER   sonic-swss orchagent/aclorch.cpp (match names :59-95)
 *   ACL_TABLE_GROUP(_MEMBER)             portsorch.cpp createAndSetPortAclTableGroup / bindAclTable: a port
 *                                        points at a group, the group's members name the tables
 *   SAMPLEPACKET and its port binding    sonic-swss orchagent/sfloworch.cpp
 * A rule that cannot be parsed is not programmed, as aclorch rejects it.
 */
import { Device } from "../models/device";
import { prefixToMask } from "../models/ip";
import { peekFeatureState } from "../models/feature-state";
import { AclState, AclType, counterKey, DEFAULT_DENY, parseRule, ruleFields, ruleName } from "../protocols/acl-rules";
import { sflowSessions } from "../sflow/agent";
import { lagOid, oid, portOid, SWITCH_OID, vlanOid } from "./asic-db";
import { put, Tables } from "./schema";

const ACL_TABLE = 0x7; // saitypes.h
const ACL_ENTRY = 0x8;
const ACL_COUNTER = 0x9;
const ACL_TABLE_GROUP = 0xb;
const ACL_TABLE_GROUP_MEMBER = 0xc;
const SAMPLEPACKET = 0xf;

/** CONFIG_DB rule field → SAI match attribute, and how its value is serialized. */
const MATCH: Record<string, [string, (v: string) => string]> = {
  SRC_IP: ["SRC_IP", ipMask],
  DST_IP: ["DST_IP", ipMask],
  SRC_IPV6: ["SRC_IPV6", (v) => v],
  DST_IPV6: ["DST_IPV6", (v) => v],
  SRC_MAC: ["SRC_MAC", macMask],
  DST_MAC: ["DST_MAC", macMask],
  IP_PROTOCOL: ["IP_PROTOCOL", (v) => `${v}&mask:0xff`],
  L4_SRC_PORT: ["L4_SRC_PORT", (v) => `${v}&mask:0xffff`],
  L4_DST_PORT: ["L4_DST_PORT", (v) => `${v}&mask:0xffff`],
  ETHER_TYPE: ["ETHER_TYPE", (v) => `${parseInt(v, 16)}&mask:0xffff`],
  VLAN_ID: ["OUTER_VLAN_ID", (v) => `${v}&mask:0xfff`],
  DSCP: ["DSCP", (v) => `${v}&mask:0x3f`],
  TCP_FLAGS: ["TCP_FLAGS", (v) => v.replace("/", "&mask:")],
  ICMP_TYPE: ["ICMP_TYPE", (v) => `${v}&mask:0xff`],
  ICMP_CODE: ["ICMP_CODE", (v) => `${v}&mask:0xff`],
  ICMPV6_TYPE: ["ICMPV6_TYPE", (v) => `${v}&mask:0xff`],
  ICMPV6_CODE: ["ICMPV6_CODE", (v) => `${v}&mask:0xff`],
  IP_TYPE: ["ACL_IP_TYPE", (v) => `SAI_ACL_IP_TYPE_${v}`],
};

function ipMask(v: string): string {
  const [ip, p] = v.split("/");
  return `${ip}&mask:${prefixToMask(Number(p ?? 32))}`;
}
function macMask(v: string): string {
  const [mac, mask = "ff:ff:ff:ff:ff:ff"] = v.toUpperCase().split("/");
  return `${mac}&mask:${mask.toUpperCase()}`;
}

export interface ChipAclEntry {
  table: string;
  rule: string;
  priority: number;
  action: "permit" | "deny";
  stage: "ingress" | "egress";
  ports: string[];
  fields: Record<string, string>;
  packets: number;
}

/** The ACL entries the chip matches packets against, in the order they win. An ACL bound nowhere is not looked up. */
export function aclEntries(d: Device): ChipAclEntry[] {
  const st = peekFeatureState<AclState>(d, "acl");
  return (st?.tables ?? []).flatMap((t) => {
    const type = (t.type ?? "ip") as AclType;
    const base = { table: t.name, stage: (t.stage ?? "ingress").toLowerCase() as "ingress" | "egress", ports: t.ports };
    const hits = (rule: string) => st!.counters?.[counterKey(t.name, rule)]?.packets ?? 0;
    const rules = [...(st!.rules[t.name] ?? [])]
      .sort((a, b) => a.seq - b.seq)
      .filter((r) => {
        try {
          return !!parseRule(type, r.match);
        } catch {
          return false;
        }
      })
      .map((r): ChipAclEntry => {
        const { PRIORITY, PACKET_ACTION, ...fields } = ruleFields(type, r);
        return { ...base, rule: ruleName(r.seq), priority: Number(PRIORITY), action: PACKET_ACTION === "DROP" ? "deny" : "permit", fields, packets: hits(ruleName(r.seq)) };
      });
    if (type !== "mac") rules.push({ ...base, rule: DEFAULT_DENY, priority: 1, action: "deny", fields: { IP_TYPE: type === "ip" ? "IPV4ANY" : "IPV6ANY" }, packets: hits(DEFAULT_DENY) });
    return rules;
  });
}

export function projectAsicFeatures(d: Device, t: Tables): void {
  const A = (type: string, id: string, row: Record<string, string>) => put(t, "ASIC_STATE", `SAI_OBJECT_TYPE_${type}:${id}`, row);
  const row = (type: string, id: string) => t.ASIC_STATE?.[`SAI_OBJECT_TYPE_${type}:${id}`];
  const entries = aclEntries(d);
  const groups = new Map<string, string>(); // "<bind point>|<stage>" → group oid
  let members = 0;
  (peekFeatureState<AclState>(d, "acl")?.tables ?? []).forEach((tb, n) => {
    const table = oid(ACL_TABLE, n + 1);
    const mine = entries.filter((e) => e.table === tb.name);
    const fields = [...new Set(mine.flatMap((e) => Object.keys(e.fields)))].flatMap((f) => (MATCH[f] ? [MATCH[f][0]] : []));
    A("ACL_TABLE", table, {
      SAI_ACL_TABLE_ATTR_ACL_STAGE: `SAI_ACL_STAGE_${(tb.stage ?? "ingress").toUpperCase()}`,
      ...Object.fromEntries(fields.map((f) => [`SAI_ACL_TABLE_ATTR_FIELD_${f}`, "true"])),
    });
    const stage = (tb.stage ?? "ingress").toUpperCase();
    for (const name of tb.ports) {
      const [kind, target] = name === "Switch" ? ["SWITCH", SWITCH_OID] : /^Vlan/.test(name) ? ["VLAN", vlanOid(Number(name.slice(4)))] : /^PortChannel/.test(name) ? ["LAG", lagOid(name)] : ["PORT", portOid(name)];
      const object = row(kind, target);
      if (!object) continue;
      const key = `${name}|${stage}`;
      if (!groups.has(key)) {
        groups.set(key, oid(ACL_TABLE_GROUP, groups.size + 1));
        A("ACL_TABLE_GROUP", groups.get(key)!, { SAI_ACL_TABLE_GROUP_ATTR_ACL_STAGE: `SAI_ACL_STAGE_${stage}`, SAI_ACL_TABLE_GROUP_ATTR_ACL_BIND_POINT_TYPE_LIST: `1:SAI_ACL_BIND_POINT_TYPE_${kind}`, SAI_ACL_TABLE_GROUP_ATTR_TYPE: "SAI_ACL_TABLE_GROUP_TYPE_PARALLEL" });
        object[`SAI_${kind}_ATTR_${stage}_ACL`] = groups.get(key)!;
      }
      A("ACL_TABLE_GROUP_MEMBER", oid(ACL_TABLE_GROUP_MEMBER, ++members), { SAI_ACL_TABLE_GROUP_MEMBER_ATTR_ACL_TABLE_GROUP_ID: groups.get(key)!, SAI_ACL_TABLE_GROUP_MEMBER_ATTR_ACL_TABLE_ID: table, SAI_ACL_TABLE_GROUP_MEMBER_ATTR_PRIORITY: "100" });
    }
    mine.forEach((e, k) => {
      const at = n * 4096 + k + 1;
      A("ACL_COUNTER", oid(ACL_COUNTER, at), { SAI_ACL_COUNTER_ATTR_TABLE_ID: table, SAI_ACL_COUNTER_ATTR_ENABLE_PACKET_COUNT: "true", SAI_ACL_COUNTER_ATTR_ENABLE_BYTE_COUNT: "true" });
      A("ACL_ENTRY", oid(ACL_ENTRY, at), {
        SAI_ACL_ENTRY_ATTR_TABLE_ID: table,
        SAI_ACL_ENTRY_ATTR_PRIORITY: String(e.priority),
        SAI_ACL_ENTRY_ATTR_ADMIN_STATE: "true",
        ...Object.fromEntries(Object.entries(e.fields).flatMap(([f, v]) => (MATCH[f] ? [[`SAI_ACL_ENTRY_ATTR_FIELD_${MATCH[f][0]}`, MATCH[f][1](v)]] : []))),
        SAI_ACL_ENTRY_ATTR_ACTION_PACKET_ACTION: e.action === "deny" ? "SAI_PACKET_ACTION_DROP" : "SAI_PACKET_ACTION_FORWARD",
        SAI_ACL_ENTRY_ATTR_ACTION_COUNTER: oid(ACL_COUNTER, at),
      });
    });
  });
  for (const s of sflowSessions(d)) {
    if (s.adminState !== "up") continue;
    A("SAMPLEPACKET", oid(SAMPLEPACKET, s.sampleRate), { SAI_SAMPLEPACKET_ATTR_SAMPLE_RATE: String(s.sampleRate), SAI_SAMPLEPACKET_ATTR_TYPE: "SAI_SAMPLEPACKET_TYPE_SLOW_PATH", SAI_SAMPLEPACKET_ATTR_MODE: "SAI_SAMPLEPACKET_MODE_EXCLUSIVE" });
    const port = row("PORT", portOid(s.port));
    if (!port) continue;
    if (s.direction !== "tx") port.SAI_PORT_ATTR_INGRESS_SAMPLEPACKET_ENABLE = oid(SAMPLEPACKET, s.sampleRate);
    if (s.direction !== "rx") port.SAI_PORT_ATTR_EGRESS_SAMPLEPACKET_ENABLE = oid(SAMPLEPACKET, s.sampleRate);
  }
}
