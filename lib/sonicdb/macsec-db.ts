/**
 * MACsec rows of every database, from the running KaY / SecY (lib/protocols/macsec.ts).
 *
 *   CONFIG_DB   MACSEC_PROFILE (docker-macsec cli/config/plugins/macsec.py); PORT.macsec: ./config-db.ts
 *   APPL_DB     MACSEC_PORT / EGRESS_SC / INGRESS_SC / EGRESS_SA / INGRESS_SA tables, written by
 *               wpa_supplicant (src/drivers/driver_macsec_sonic.c): SAK and auth key in upper-case
 *               hex, auth key = AES(SAK, 0)
 *   STATE_DB    the same tables with state "ok", written by macsecorch (macsecorch.cpp:1317-2166)
 *   ASIC_DB     SAI_OBJECT_TYPE_MACSEC, _PORT, _FLOW, _SC, _SA (macsecorch.cpp:1030-2295); a
 *               128-bit SAK sits in bytes 16..31 of the attribute. Object types: saitypes.h:278-282
 *   COUNTERS_DB COUNTERS_MACSEC_NAME_MAP and the polled SA statistics (macsecorch.cpp:47-66)
 *   Not projected: the MACsec ACL tables of macsecorch. Their effect (EAPOL only until a key is
 *   agreed) is in the data plane.
 */
import { Device, interfaceByName } from "../models/device";
import { Aes } from "../protocols/macsec-crypto";
import { MacsecPort, encrypts, fromHex, peekMacsec, peekMacsecRuntime, replayWindow, sciOf, toHex } from "../protocols/macsec";
import { Row, Tables, put } from "./schema";

const bool = (b: boolean) => (b ? "true" : "false");
const portNum = (name: string) => Number(/\d+$/.exec(name)?.[0] ?? 0);
const oid = (type: number, n: number) => `oid:0x${type.toString(16)}${n.toString(16).padStart(12, "0")}`;
const saOid = (port: string, an: string, rx: boolean) => oid(0x5c, portNum(port) * 8 + Number(an) * 2 + (rx ? 1 : 0) + 1);

function sessions(d: Device): [string, MacsecPort, string][] {
  return Object.entries(peekMacsecRuntime(d)?.ports ?? {}).flatMap(([name, p]) => {
    const iface = interfaceByName(d, name);
    return iface ? [[name, p, sciOf(iface)] as [string, MacsecPort, string]] : [];
  });
}

const authKey = (sak: string) => toHex(new Aes(fromHex(sak)).encrypt(new Uint8Array(16))).toUpperCase();

export function projectMacsecConfig(d: Device, t: Tables): void {
  for (const [name, row] of Object.entries(peekMacsec(d)?.profiles ?? {})) put(t, "MACSEC_PROFILE", name, { ...row });
}

export function projectMacsecAppl(d: Device, t: Tables): void {
  for (const [port, p, sci] of sessions(d)) {
    const win = replayWindow(p);
    put(t, "MACSEC_PORT_TABLE", port, {
      enable: bool(p.encodingAn !== undefined),
      cipher_suite: p.cipher,
      send_sci: p.cfg.send_sci,
      enable_protect: "true",
      enable_encrypt: bool(encrypts(p)),
      enable_replay_protect: bool(win !== undefined),
      replay_window: String(win ?? 0),
    });
    put(t, "MACSEC_EGRESS_SC_TABLE", `${port}:${sci}`, { encoding_an: String(p.encodingAn ?? 0) });
    const keyed = (sa: { sak: string; ssci: number; salt: string }) => ({ sak: sa.sak.toUpperCase(), auth_key: authKey(sa.sak), ssci: String(sa.ssci), salt: sa.salt.toUpperCase() });
    for (const [an, sa] of Object.entries(p.txSa)) put(t, "MACSEC_EGRESS_SA_TABLE", `${port}:${sci}:${an}`, { ...keyed(sa), next_pn: "1" });
    if (!p.peer?.live) continue;
    put(t, "MACSEC_INGRESS_SC_TABLE", `${port}:${p.peer.sci}`, { Null: "Null" });
    for (const [an, sa] of Object.entries(p.rxSa)) put(t, "MACSEC_INGRESS_SA_TABLE", `${port}:${p.peer.sci}:${an}`, { active: "true", ...keyed(sa), lowest_acceptable_pn: "1" });
  }
}

export function projectMacsecState(d: Device, t: Tables): void {
  const appl: Tables = {};
  projectMacsecAppl(d, appl);
  for (const [table, rows] of Object.entries(appl)) {
    for (const key of Object.keys(rows)) put(t, table, key.replace(/:/g, "|"), { state: "ok", ...(table === "MACSEC_PORT_TABLE" ? { max_sa_per_sc: "4" } : {}) });
  }
}

export function projectMacsecAsic(d: Device, t: Tables, portOid: (name: string) => string): void {
  const list = sessions(d);
  if (!list.length) return;
  const A = (type: string, key: string, row: Row) => put(t, "ASIC_STATE", `SAI_OBJECT_TYPE_${type}:${key}`, row);
  for (const dir of ["EGRESS", "INGRESS"]) A("MACSEC", oid(0x58, dir === "EGRESS" ? 1 : 2), { SAI_MACSEC_ATTR_DIRECTION: `SAI_MACSEC_DIRECTION_${dir}`, SAI_MACSEC_ATTR_PHYSICAL_BYPASS_ENABLE: "true" });
  for (const [port, p, sci] of list) {
    for (const rx of [false, true]) {
      const dir = { v: `SAI_MACSEC_DIRECTION_${rx ? "INGRESS" : "EGRESS"}`, n: portNum(port) * 2 + (rx ? 2 : 1) };
      A("MACSEC_PORT", oid(0x59, dir.n), { SAI_MACSEC_PORT_ATTR_MACSEC_DIRECTION: dir.v, SAI_MACSEC_PORT_ATTR_PORT_ID: portOid(port) });
      if (rx && !p.peer?.live) continue;
      A("MACSEC_FLOW", oid(0x5a, dir.n), { SAI_MACSEC_FLOW_ATTR_MACSEC_DIRECTION: dir.v });
      A("MACSEC_SC", oid(0x5b, dir.n), {
        SAI_MACSEC_SC_ATTR_MACSEC_DIRECTION: dir.v,
        SAI_MACSEC_SC_ATTR_FLOW_ID: oid(0x5a, dir.n),
        SAI_MACSEC_SC_ATTR_MACSEC_SCI: BigInt(`0x${rx ? p.peer!.sci : sci}`).toString(),
        SAI_MACSEC_SC_ATTR_ENCRYPTION_ENABLE: bool(encrypts(p)),
        SAI_MACSEC_SC_ATTR_MACSEC_EXPLICIT_SCI_ENABLE: p.cfg.send_sci,
        SAI_MACSEC_SC_ATTR_MACSEC_CIPHER_SUITE: `SAI_MACSEC_CIPHER_SUITE_${p.cipher.replace(/-/g, "_")}`,
      });
      for (const [an, sa] of Object.entries(rx ? p.rxSa : p.txSa)) {
        A("MACSEC_SA", saOid(port, an, rx), {
          SAI_MACSEC_SA_ATTR_MACSEC_DIRECTION: dir.v,
          SAI_MACSEC_SA_ATTR_SC_ID: oid(0x5b, dir.n),
          SAI_MACSEC_SA_ATTR_AN: an,
          SAI_MACSEC_SA_ATTR_SAK: sa.sak.toUpperCase().padStart(64, "0"),
          SAI_MACSEC_SA_ATTR_SALT: sa.salt.toUpperCase(),
          SAI_MACSEC_SA_ATTR_MACSEC_SSCI: String(sa.ssci),
          SAI_MACSEC_SA_ATTR_AUTH_KEY: authKey(sa.sak),
          [rx ? "SAI_MACSEC_SA_ATTR_MINIMUM_INGRESS_XPN" : "SAI_MACSEC_SA_ATTR_CONFIGURED_EGRESS_XPN"]: "1",
        });
      }
    }
  }
}

export function projectMacsecCounters(d: Device, t: Tables): void {
  const map: Row = {}, rxMap: Row = {}, txMap: Row = {};
  const S = (row: Record<string, number>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [`SAI_MACSEC_SA_STAT_${k}`, String(v)]));
  for (const [port, p, sci] of sessions(d)) {
    for (const [an, sa] of Object.entries(p.txSa)) {
      const id = saOid(port, an, false);
      map[`${port}:${sci}:${an}`] = txMap[`${port}:${sci}:${an}`] = id;
      put(t, "COUNTERS", id, {
        SAI_MACSEC_SA_ATTR_CURRENT_XPN: String(sa.nextPn),
        ...S({ OCTETS_ENCRYPTED: sa.octetsEncrypted, OCTETS_PROTECTED: sa.octetsProtected, OUT_PKTS_ENCRYPTED: sa.pktsEncrypted, OUT_PKTS_PROTECTED: sa.pktsProtected }),
      });
    }
    for (const [an, sa] of Object.entries(p.rxSa)) {
      const id = saOid(port, an, true);
      map[`${port}:${p.peer?.sci}:${an}`] = rxMap[`${port}:${p.peer?.sci}:${an}`] = id;
      put(t, "COUNTERS", id, {
        SAI_MACSEC_SA_ATTR_CURRENT_XPN: String(sa.nextPn),
        // Validation is strict, so "unchecked", "invalid" and "unused SA" frames cannot occur.
        ...S({
          OCTETS_ENCRYPTED: sa.octetsEncrypted, OCTETS_PROTECTED: sa.octetsProtected, IN_PKTS_UNCHECKED: 0, IN_PKTS_DELAYED: sa.delayed, IN_PKTS_LATE: sa.late,
          IN_PKTS_INVALID: 0, IN_PKTS_NOT_VALID: sa.notValid, IN_PKTS_NOT_USING_SA: 0, IN_PKTS_UNUSED_SA: 0, IN_PKTS_OK: sa.ok,
        }),
      });
    }
  }
  if (!Object.keys(map).length) return;
  put(t, "COUNTERS_MACSEC_NAME_MAP", "", map);
  put(t, "COUNTERS_MACSEC_SA_RX_NAME_MAP", "", rxMap);
  put(t, "COUNTERS_MACSEC_SA_TX_NAME_MAP", "", txMap);
}
