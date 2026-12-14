/**
 * AAA SONiC feature module. Source: aaa.txt. Follows the ./vlan.ts pattern;
 * config-plane state lives in the per-device feature store (feature-state.ts).
 *
 * Models the AAA authentication settings aaa.txt actually configures + renders:
 *
 *   config aaa authentication login <methods...>            (login default group ...)
 *   config aaa authentication login default                 (reset to local)
 *   config aaa authentication failthrough <enable|disable|default>
 *   config aaa authentication fallback   <enable|disable|default>
 *   config aaa authorization <tacacs+|local|"tacacs+ local">   commands of TACACS+ users (config/aaa.py)
 *   config aaa accounting    <disable|tacacs+|local|"tacacs+ local">
 *   show aaa                                                 AAA Authentication Information
 *
 * A `tacacs+` login method is rejected while no TACACS+ global passkey is set
 * (`config tacacs passkey` / `tacacs-server key`), matching aaa.txt TC-4/TC-5;
 * bad enums map to the "Invalid input" error (TC-16/TC-17). Who may log in with this:
 * lib/protocols/aaa/login.ts.
 */
import { CommandContext, CommandResult, OutputLine, line, err, muted } from "../types";
import { SonicCmd, SonicFeatureModule, positional } from "./types";
import { featureState, peekFeatureState } from "../../models/feature-state";

export interface AaaState {
  /** Ordered login method-list; empty = default (local). */
  loginMethods: string[];
  failthrough: boolean;
  fallback: boolean;
  /** AAA|authorization and AAA|accounting `login`: method lists, unset = default (local / disable). */
  authorization?: string[];
  accounting?: string[];
}

const VALID_METHODS = ["local", "tacacs+", "radius"];
const INVALID_INPUT = '% Error: Invalid input detected at "^" marker.';
const TACACS_NO_PASSKEY =
  "%Error: Authentication with 'tacacs+' is not allowed when passkey not exists.";

function aaaState(ctx: CommandContext): AaaState {
  return featureState<AaaState>(ctx.device, "aaa", () => ({
    loginMethods: [],
    failthrough: false,
    fallback: false,
  }));
}

/** enable -> true; disable/default -> false; anything else -> null (invalid). */
function parseToggle(tok: string | undefined): boolean | null {
  if (tok === "enable") return true;
  if (tok === "disable" || tok === "default") return false;
  return null;
}

const config: SonicCmd[] = [
  {
    path: ["aaa", "authentication", "login"],
    summary: "Set the login authentication method-list (e.g. radius local)",
    run(args, ctx): CommandResult {
      const st = aaaState(ctx);
      const methods = positional(args);
      if (methods.length === 0) {
        return { output: [err("Usage: config aaa authentication login <local|radius|tacacs+ ...|default>")] };
      }
      if (methods.length === 1 && methods[0] === "default") {
        st.loginMethods = [];
        return { output: [muted("login-method : local (default)")] };
      }
      if (methods.some((m) => !VALID_METHODS.includes(m))) {
        return { output: [err(INVALID_INPUT)] };
      }
      // TACPLUS|global passkey (aaa_table_hard_dependency_check, config/main.py:2652-2661)
      if (methods.includes("tacacs+") && !peekFeatureState<{ globalKey?: string }>(ctx.device, "tacacs")?.globalKey) {
        return { output: [err(TACACS_NO_PASSKEY)] };
      }
      st.loginMethods = methods;
      return { output: [muted(`login-method : ${methods.join(", ")}`)] };
    },
  },
  {
    path: ["aaa", "authentication", "failthrough"],
    summary: "Allow AAA fail-through [enable|disable|default]",
    run(args, ctx): CommandResult {
      const v = parseToggle(positional(args)[0]);
      if (v === null) return { output: [err(INVALID_INPUT)] };
      aaaState(ctx).failthrough = v;
      return { output: [muted(`failthrough : ${v ? "enabled" : "disabled (default)"}`)] };
    },
  },
  {
    path: ["aaa", "authentication", "fallback"],
    summary: "Allow AAA fallback [enable|disable|default]",
    run(args, ctx): CommandResult {
      const v = parseToggle(positional(args)[0]);
      if (v === null) return { output: [err(INVALID_INPUT)] };
      aaaState(ctx).fallback = v;
      return { output: [muted(`fallback : ${v ? "enabled" : "disabled (default)"}`)] };
    },
  },
  {
    path: ["aaa", "authorization"],
    summary: "Who authorizes the commands of TACACS+ users [tacacs+|local|tacacs+ local]",
    run: (args, ctx) => setMethods(ctx, "authorization", args, ["tacacs+", "local", "tacacs+ local"]),
  },
  {
    path: ["aaa", "accounting"],
    summary: "Where commands are recorded [disable|tacacs+|local|tacacs+ local]",
    run: (args, ctx) => setMethods(ctx, "accounting", args, ["disable", "tacacs+", "local", "tacacs+ local"]),
  },
];

/** AAA|authorization / AAA|accounting `login` (config/aaa.py authorization(), accounting()). */
function setMethods(ctx: CommandContext, key: "authorization" | "accounting", args: string[], allowed: string[]): CommandResult {
  const v = positional(args).join(" ");
  if (!v) return { output: [line('Argument "protocol" is required')] };
  if (!allowed.includes(v)) return { output: [line("Not a valid command")] };
  const st = aaaState(ctx);
  if (v === "disable") delete st[key];
  else st[key] = v.split(" ");
  return { output: [] };
}

function renderAaa(ctx: CommandContext): OutputLine[] {
  const st = aaaState(ctx);
  return [
    line("AAA Authentication Information"),
    line(`failthrough : ${st.failthrough ? "enabled" : "disabled (default)"}`),
    line(`fallback : ${st.fallback ? "enabled" : "disabled (default)"}`),
    line(`login-method : ${st.loginMethods.length ? st.loginMethods.join(", ") : "local (default)"}`),
    // sonic-utilities show/main.py aaa(): "AAA <table> login <methods>"
    ...(["authorization", "accounting"] as const).flatMap((k) => (st[k] ? [line(`AAA ${k} login ${st[k]!.join(",")}`)] : [])),
  ];
}

const show: SonicCmd[] = [
  { path: ["aaa"], summary: "Show AAA authentication information", run: (_a, ctx) => ({ output: renderAaa(ctx) }) },
];

export const aaaModule: SonicFeatureModule = { id: "aaa", config, show };
