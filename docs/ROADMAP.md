# Roadmap

What is simulated: the feature labs in the app (**Feature labs** in the left bar)
and [SONIC_FEATURES.md](SONIC_FEATURES.md).

## Not simulated yet

The same list is shown at the end of the feature labs. It comes from `ROADMAP` in
`lib/sonic/feature-registry.ts`.

| Feature | Today |
|---|---|
| PFC watchdog | Its configuration is stored and shown. It never detects a storm. |
| TACACS+ and RADIUS logins | Servers can be configured. No login is sent to them. |
| Port breakout | The breakout mode is stored. The ports of the switch stay the same. |
| Port descriptions | The CLI accepts the command and says that it is not modelled. |
| Counter polling intervals | The interval is stored. Counters are always read every second. |
| IS-IS, 802.1X and MSTP | The CLI saves the commands and says that nothing acts on them. |
| MACsec and SRv6 | There are no commands and no protocol for them. |

## Before production

See "Known issues" in [AUDIT_REPORT.md](../AUDIT_REPORT.md).
