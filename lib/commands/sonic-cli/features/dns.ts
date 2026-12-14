/**
 * DNS modal behaviour. configure-view (KLISH `ip name-server`):
 *   ip name-server <ip> [vrf mgmt]     add a DNS nameserver
 *   no ip name-server <ip>             delete a DNS nameserver
 * Delegates to the tested Click `config dns nameserver add/del` so the resolver
 * config state (CONFIG_DB DNS_SERVER list) is not duplicated here.
 *
 * The `source-interface` variants (`[no] ip name-server source-interface ...`)
 * have NO Click equivalent, so this handler returns null for them and lets the
 * grammar-aware fallback report them as recognized-but-not-cloned.
 */
import { muted } from "../../types";
import { registerModal } from "../registry";

registerModal({
  id: "dns",
  views: ["configure-view"],
  keywords: ["ip"],
  run({ isNo, args, delegate }) {
    // Only claim `ip name-server ...`; anything else on `ip` is not ours.
    if (args[0]?.toLowerCase() !== "name-server") return null;

    const sub = args[1];
    // `[no] ip name-server source-interface ...` — no Click equivalent; fall through.
    if (sub?.toLowerCase() === "source-interface") return null;

    if (!sub || !/[.:]/.test(sub)) return null; // the dispatcher prints the klish error
    const vrf = args.slice(2).join(" ").toLowerCase();
    if (vrf && (isNo || vrf !== "vrf mgmt")) return null; // the grammar has no other VRF here

    const out = delegate(`config dns nameserver ${isNo ? "del" : "add"} ${sub}`);
    // `vrf mgmt` is accepted by real KLISH but the resolver VRF is not modelled.
    if (vrf) out.push(muted("(simulator) the server is used, but queries leave from the default VRF: DNS in the management VRF is not simulated"));
    return { output: out };
  },
});
