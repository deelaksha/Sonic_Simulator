/**
 * IS-IS feature lab: four switches in a ring, two areas, hosts at opposite corners.
 *
 *   H1 ── S1 ──(LAN)── S2          S1, S2: area 49.0001
 *          │            │
 *         S4 ───────── S3 ── H3    S3, S4: area 49.0002
 *
 * Every router is level-1-2, so the ring is one contiguous level-2 backbone
 * (FRR 10.3 does not leak level-1 routes into level 2). S1–S2 is an ordinary
 * broadcast circuit with a DIS and a pseudonode; the other links are
 * point-to-point. IS-IS has no KLISH commands in SONiC: it is configured
 * through FRR's vtysh. `lsp-gen-interval 1` (default 30 s) makes LSP changes
 * visible at once, and hellos are padded only until the adjacency is up.
 */
import { LabApi, registerLab } from "./registry";

interface Port {
  ip: string;
  prefix: number;
  kind: "lan" | "p2p" | "host";
}
interface Router {
  area: string;
  ports: Port[];
}

const p2p = (ip: string): Port => ({ ip, prefix: 30, kind: "p2p" });

/** Ports in order: Ethernet0, Ethernet1, Ethernet2. */
const ROUTERS: Router[] = [
  { area: "49.0001", ports: [{ ...p2p("10.0.12.1"), kind: "lan" }, p2p("10.0.14.1"), { ip: "192.168.1.1", prefix: 24, kind: "host" }] },
  { area: "49.0001", ports: [{ ...p2p("10.0.12.2"), kind: "lan" }, p2p("10.0.23.1")] },
  { area: "49.0002", ports: [p2p("10.0.34.1"), p2p("10.0.23.2"), { ip: "192.168.3.1", prefix: 24, kind: "host" }] },
  { area: "49.0002", ports: [p2p("10.0.34.2"), p2p("10.0.14.2")] },
];

/** The vtysh lines of router S<n>. */
export function isisLabScript(n: number): string[] {
  const r = ROUTERS[n - 1];
  return [
    "configure terminal",
    "router isis 1",
    `net ${r.area}.0000.0000.000${n}.00`,
    "lsp-gen-interval 1",
    "log-adjacency-changes",
    "interface Loopback0",
    "ip router isis 1",
    ...r.ports.flatMap((p, i) => [
      `interface Ethernet${i}`,
      "ip router isis 1",
      ...(p.kind === "host" ? ["isis passive"] : ["isis hello padding during-adjacency-formation"]),
      ...(p.kind === "p2p" ? ["isis network point-to-point"] : []),
    ]),
    "end",
  ];
}

export const vtysh = (lines: string[]) => `vtysh ${lines.map((l) => `-c "${l}"`).join(" ")}`;

registerLab("isis", (api: LabApi) => {
  api.newLab();
  const s = [{ x: 200, y: 120 }, { x: 560, y: 120 }, { x: 560, y: 380 }, { x: 200, y: 380 }].map((pos, i) => {
    const id = api.addDevice("switch", pos, 4);
    api.rename(id, `S${i + 1}`);
    return id;
  });
  const h1 = api.addDevice("pc", { x: 20, y: 250 });
  const h3 = api.addDevice("pc", { x: 760, y: 250 });
  api.rename(h1, "H1");
  api.rename(h3, "H3");
  for (const [h, net] of [[h1, "192.168.1"], [h3, "192.168.3"]]) {
    api.setInterfaceIp(h, `${h}-if0`, `${net}.10`, 24);
    api.setDefaultGateway(h, `${net}.1`);
  }
  const [s1, s2, s3, s4] = s;
  api.connect(s1, `${s1}-if0`, s2, `${s2}-if0`);
  api.connect(s2, `${s2}-if1`, s3, `${s3}-if1`);
  api.connect(s3, `${s3}-if0`, s4, `${s4}-if0`);
  api.connect(s4, `${s4}-if1`, s1, `${s1}-if1`);
  api.connect(h1, `${h1}-if0`, s1, `${s1}-if2`);
  api.connect(h3, `${h3}-if0`, s3, `${s3}-if2`);
  s.forEach((id, i) => {
    ROUTERS[i].ports.forEach((p, k) => api.setInterfaceIp(id, `${id}-if${k}`, p.ip, p.prefix));
    api.runCliScript(id, ["configure terminal", "interface Loopback 0", `ip address 10.255.0.${i + 1}/32`, "end"]);
    api.exec(id, "exit"); // KLISH → Linux shell, where vtysh lives
    api.exec(id, vtysh(isisLabScript(i + 1)));
    api.exec(id, "sonic-cli");
  });
  api.hint(s1, [
    "IS-IS lab: S1, S2 in area 49.0001 and S3, S4 in area 49.0002, all level-1-2, metric 10 per link.",
    "IS-IS is configured in FRR, not in sonic-cli: `exit` to the Linux shell, then use vtysh.",
    'Adjacencies:  vtysh -c "show isis neighbor"   (S1–S2 forms at level 1 and 2, across areas only at level 2)',
    'Database and paths:  vtysh -c "show isis database detail"   ·   vtysh -c "show isis topology"',
    'Routes:  vtysh -c "show ip route isis"   ·   configuration:  vtysh -c "show running-config"',
    "From H1:  ping 192.168.3.10   (two equal paths: via S2 and via S4)",
    "Watch the protocol:  sudo tcpdump -i Ethernet0 -e -v   (hellos, LSPs and CSNPs are 802.3 frames, not IP)",
  ]);
  api.finish("IS-IS Lab — S1–S4 ring, areas 49.0001 and 49.0002", s1);
});
