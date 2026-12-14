/**
 * `show running-configuration` lines of tacacs-server, radius-server and aaa
 * (command forms: tacacs.xml, radius.xml, aaa.xml). The servers come before the
 * method list, which needs the TACACS+ key on replay. A real switch prints the
 * keys encrypted; the simulator stores and prints them as typed.
 */
import { registerRcSection } from "./registry";
import { peekFeatureState } from "../../../models/feature-state";
import type { TacacsState } from "../../sonic/tacacs";
import type { RadiusState } from "../../sonic/radius";
import type { AaaState } from "../../sonic/aaa";

const opt = (word: string, v: string | number | undefined) => (v === undefined ? "" : ` ${word} ${v}`);
const block = (lines: string[]) => (lines.length ? [lines] : []);
const klishIf = (name: string) => name.replace(/^eth0$/, "Management0").replace(/^([A-Za-z]+)(\d)/, "$1 $2");

registerRcSection({
  id: "tacacs-server",
  order: 95,
  keywords: [["tacacs-server"]],
  global(dev) {
    const st = peekFeatureState<TacacsState>(dev, "tacacs");
    if (!st) return [];
    return block([
      ...(st.sourceInterface ? [`tacacs-server source-interface ${klishIf(st.sourceInterface)}`] : []),
      ...(st.timeout !== undefined ? [`tacacs-server timeout ${st.timeout}`] : []),
      ...(st.authType ? [`tacacs-server auth-type ${st.authType}`] : []),
      ...(st.globalKey ? [`tacacs-server key ${st.globalKey}`] : []),
      ...st.servers.map((s) => `tacacs-server host ${s.ip}${opt("port", s.port)}${opt("timeout", s.timeout)}${opt("key", s.key)}${opt("type", s.type)}${opt("priority", s.priority)}${opt("vrf", s.vrf)}`),
    ]);
  },
});

registerRcSection({
  id: "radius-server",
  order: 96,
  keywords: [["radius-server"]],
  global(dev) {
    const st = peekFeatureState<RadiusState>(dev, "radius");
    if (!st) return [];
    return block([
      ...["nas-ip", "statistics", "timeout", "retransmit", "key", "auth-type"].flatMap((k) => (st.global[k] ? [`radius-server ${k} ${st.global[k]}`] : [])),
      ...st.servers.map(
        (s) =>
          `radius-server host ${s.ip}${opt("auth-port", s.authPort)}${opt("timeout", s.timeout)}${opt("retransmit", s.retransmit)}${opt("key", s.key)}${opt("auth-type", s.authType)}${opt("priority", s.priority)}${opt("source-interface", s.sourceInterface && klishIf(s.sourceInterface))}${opt("vrf", s.vrf)}`,
      ),
    ]);
  },
});

registerRcSection({
  id: "aaa",
  order: 97,
  keywords: [["aaa"]],
  global(dev) {
    const st = peekFeatureState<AaaState>(dev, "aaa");
    if (!st) return [];
    const words = st.loginMethods.map((m, i, all) => (m === "local" || (i > 0 && all[i - 1] !== "local") ? m : `group ${m}`));
    return block([...(st.loginMethods.length ? [`aaa authentication login default ${words.join(" ")}`] : []), ...(st.failthrough ? ["aaa authentication failthrough enable"] : [])]);
  },
});
