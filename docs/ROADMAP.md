# Roadmap

What is simulated: the feature labs in the app (**Feature labs** in the left bar)
and [SONIC_FEATURES.md](SONIC_FEATURES.md).

## Not simulated yet

The same list is shown at the end of the feature labs. It comes from `ROADMAP` in
`lib/sonic/feature-registry.ts`.

| Feature | Today |
|---|---|
| 802.1X and MSTP | The CLI saves the commands and says that nothing acts on them. |

## Limits of what is simulated

| Area | Not simulated |
|---|---|
| PFC and PFC watchdog | Priority-group drop counters, global pause, `pfcwd start_default` |
| Port breakout | Automatic breakout. The default lab switch has ports with one lane, so it refuses breakout. |
| SSH, TACACS+, RADIUS | SSH encryption and a remote shell that stays open, RADIUS MSCHAPv2, AAA servers with IPv6 addresses or names |
| BGP | Peer groups, passwords, unnumbered peers, aggregation, dampening, route reflectors, maximum-prefix |
| OSPF | Encrypted keys, virtual links, filter lists |
| IS-IS | IPv6, VRFs, several instances, route leaking between levels |
| BFD, NTP, DNS | Sessions over IPv6 |
| MACsec | MACsec ACL tables in ASIC_DB, delay protection, fallback keys, profile changes on a running port |
| SRv6 | More than one segment in the chip path, BGP L3VPN over SRv6 |
| Spanning tree | Port roles are worked out from the cables and the configuration. BPDUs are sent, but not negotiated. |
| Broadcast storms | A looping frame is followed over 16 switches and then reported as a loop. It does not run on between commands. |
| Chip memory | The chip view shows the tables that the software programs. Vendor-internal memory layout, real table sizes and real latency differ per chip. |

## Before production

See "Known issues" in [AUDIT_REPORT.md](../AUDIT_REPORT.md).
