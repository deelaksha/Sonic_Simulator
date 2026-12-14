/**
 * TACACS+ modal behaviour. configure-view (KLISH `tacacs-server ...`):
 *   tacacs-server host <host> [port <n>] [timeout <n>] [key <k> [encrypted]]
 *                            [type <t>] [priority <n>] [vrf mgmt]   add/update a server
 *   no tacacs-server host <host>                                     delete a server
 *   tacacs-server timeout <1-60>                                     global timeout
 *   tacacs-server auth-type <pap|chap|mschap|login>                  global auth-type
 *   tacacs-server key <secret> [encrypted]                          global shared secret
 * Delegates to the tested Click `config tacacs add/delete/timeout/authtype/passkey`.
 *
 * `no tacacs-server {timeout,auth-type,key}` is `config tacacs default ...`.
 * `[no] tacacs-server source-interface <if>` writes TACPLUS|global src_intf, which
 * Click has no command for.
 */
import { err } from "../../types";
import { registerModal } from "../registry";
import { featureState } from "../../../models/feature-state";
import type { TacacsState } from "../../sonic/tacacs";
import { ifArg } from "./klish-show-util";

/** KLISH `port <n> timeout <n> key <k> [encrypted] type <t> priority <n> vrf mgmt` -> `config tacacs add` flags. */
function buildHostOpts(rest: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const kw = rest[i].toLowerCase();
    const val = rest[i + 1];
    if (kw === "port" && val !== undefined) parts.push(`-o ${rest[++i]}`);
    else if (kw === "timeout" && val !== undefined) parts.push(`-t ${rest[++i]}`);
    else if (kw === "key" && val !== undefined) parts.push(`-k ${rest[++i]}`);
    else if (kw === "type" && val !== undefined) parts.push(`-a ${rest[++i]}`);
    else if (kw === "priority" && val !== undefined) parts.push(`-p ${rest[++i]}`);
    else if (kw === "vrf" && val?.toLowerCase() === "mgmt") { parts.push("-m"); i++; }
    // "encrypted" and any stray tokens are ignored (no Click equivalent).
  }
  return parts.length ? ` ${parts.join(" ")}` : "";
}

registerModal({
  id: "tacacs",
  views: ["configure-view"],
  keywords: ["tacacs-server"],
  run({ ctx, isNo, args, delegate }) {
    const sub = args[0]?.toLowerCase() ?? "";

    if (sub === "host") {
      const host = args[1];
      if (!host) return { output: [err("% TACACS+ server host required.")] };
      if (isNo) return { output: delegate(`config tacacs delete ${host}`) };
      return { output: delegate(`config tacacs add ${host}${buildHostOpts(args.slice(2))}`) };
    }

    if (sub === "timeout") {
      if (isNo) return { output: delegate("config tacacs default timeout") };
      if (!args[1]) return { output: [err("% timeout value required.")] };
      return { output: delegate(`config tacacs timeout ${args[1]}`) };
    }

    if (sub === "auth-type") {
      if (isNo) return { output: delegate("config tacacs default authtype") };
      if (!args[1]) return { output: [err("% auth-type value required.")] };
      return { output: delegate(`config tacacs authtype ${args[1]}`) };
    }

    if (sub === "key") {
      if (isNo) return { output: delegate("config tacacs default passkey") };
      if (!args[1]) return { output: [err("% key value required.")] };
      return { output: delegate(`config tacacs passkey ${args[1]}`) };
    }

    if (sub === "source-interface") {
      const st = featureState<TacacsState>(ctx.device, "tacacs", () => ({ servers: [], globalKey: undefined, authType: undefined, timeout: undefined }));
      if (isNo) {
        delete st.sourceInterface;
        return { output: [] };
      }
      const name = ifArg(args, 1)?.name.replace(/^Management0$/, "eth0"); // the management port of the model is eth0
      if (!name) return { output: [err("% source interface required.")] };
      if (!ctx.device.interfaces.some((i) => i.name === name)) return { output: [err(`% Interface ${name} does not exist.`)] };
      st.sourceInterface = name;
      return { output: [] };
    }

    return null;
  },
});
