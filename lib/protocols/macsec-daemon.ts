/**
 * MACsec Key Agreement (IEEE 802.1X-2010 §9, §11.11) as the macsec container runs
 * it: macsecmgrd starts one wpa_supplicant per port whose PORT row names a profile
 * (sonic-swss cfgmgr/macsecmgr.cpp), its KaY talks to the neighbour in MKPDUs
 * (./macsec-mka.ts) and its CP state machine (ieee802_1x_cp.c) installs the keys
 * in the SecY (./macsec.ts).
 *
 *   every 2 s a MKPDU; a peer is live once it lists our identifier and message
 *   number, and gone after 6 s of silence (all keys are then deleted);
 *   key server = the live member that offers it with the lowest priority value,
 *   then the lowest MAC (ieee802_1x_kay_elect_key_server);
 *   the key server makes the SAK when the live list changes, when rekey_period is
 *   over or when packet numbers run out, but not within 6 s of the previous one,
 *   and repeats it until the peer reports that it receives with it;
 *   the first SAK is used at once by both ends; a later one by the server when the
 *   peer receives with it, by the peer when the server transmits with it, and the
 *   old one is deleted 3 s later.
 *
 * Simplifications: a cable has one far end, so a port has one peer; potential and
 * live peer are one record with a flag. A profile edit is not applied to ports that
 * already run it, as on the real switch.
 */
import { registerDaemon } from "../control/daemon";
import { transmitL2 } from "../control/packet";
import { logEvent } from "../control/syslog";
import { Device, interfaceByName, isSwitch } from "../models/device";
import { NetInterface } from "../models/interface";
import { Frame } from "../models/packet";
import { normalizeMac } from "../models/mac";
import { SimContext } from "../engine/context";
import { featureEnabled } from "./cpu-features";
import {
  CipherSuite, EAPOL_ETHERTYPE, MACSEC_ETHERTYPE, MacsecPeer, MacsecPort, MacsecProfile, Sak, decodeCak, encrypts, fromHex, isXpn,
  macsecRuntime, parseSecTag, peekMacsec, peekMacsecRuntime, sciOf, toHex,
} from "./macsec";
import { Mkpdu, PAE_GROUP_MAC, checkIcv, decodeMkpdu, deriveKeys, deriveSak, encodeMkpdu, unwrapSak, wrapSak } from "./macsec-mka";

const HELLO_MS = 2000;
const LIFE_MS = 6000;
const RETIRE_MS = 3000;
const PN_EXHAUSTION = 0xc0000000; // ieee802_1x_kay.c PENDING_PN_EXHAUSTION

/** Good enough here: these keys protect simulated frames. */
const random = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 256));
const macOf = (s: string) => fromHex(normalizeMac(s).replace(/:/g, ""));
const l2Of = (src: string) => [...macOf(PAE_GROUP_MAC), ...macOf(src), EAPOL_ETHERTYPE >> 8, EAPOL_ETHERTYPE & 0xff];

/** wpa_supplicant refuses a CAK that does not decode to 32 / 64 hex digits: macsecmgrd then gives up on the port. */
export function validKeys(p: MacsecProfile): boolean {
  const cak = decodeCak(p.primary_cak);
  return cak.length === (p.cipher_suite.includes("256") ? 32 : 16) && !cak.includes(NaN) && /^([0-9a-f]{2}){1,32}$/i.test(p.primary_ckn);
}

/** Ports that should run MACsec: PORT.macsec names an existing profile and the macsec container runs. */
function wanted(device: Device): Map<string, string> {
  const cfg = peekMacsec(device);
  if (!cfg || !isSwitch(device.type) || !featureEnabled(device, "macsec")) return new Map();
  return new Map(Object.entries(cfg.ports).filter(([, profile]) => cfg.profiles[profile] && validKeys(cfg.profiles[profile])));
}

const orchagent = (device: Device, now: number, text: string) => logEvent(device, now, "NOTICE", "swss#orchagent", text);

// --- the CP state machine: which keys are installed and used --------------------------

function deleteSas(device: Device, iface: NetInterface, p: MacsecPort, key: Sak | undefined, now: number): void {
  if (!key) return;
  for (const [sas, sci] of [[p.rxSa, p.peer?.sci], [p.txSa, sciOf(iface)]] as const) {
    if (sas[key.an]?.sak !== key.key) continue;
    delete sas[key.an];
    orchagent(device, now, `:- deleteMACsecSA: MACsec SA ${iface.name}:${sci}:${key.an} is deleted.`);
  }
}

function retire(device: Device, iface: NetInterface, p: MacsecPort, now: number): void {
  deleteSas(device, iface, p, p.old, now);
  p.old = p.latest;
  p.latest = undefined;
  p.retireAt = undefined;
}

function startTransmit(device: Device, iface: NetInterface, p: MacsecPort, now: number): void {
  p.latest!.tx = true;
  p.encodingAn = p.latest!.an;
  if (p.old) p.retireAt = now + RETIRE_MS;
  else retire(device, iface, p, now);
}

function installSak(device: Device, iface: NetInterface, p: MacsecPort, sak: Omit<Sak, "salt" | "rx" | "tx">, now: number): void {
  deleteSas(device, iface, p, p.latest, now); // a key that was never used
  const xpn = isXpn(p.cipher);
  // XPN salt: the key identifier, mixed with the key number (ieee802_1x_kay.c). Other suites have neither salt nor SSCI.
  const salt = xpn ? fromHex(sak.mi) : new Array(12).fill(0);
  if (xpn) [sak.kn >> 8, sak.kn, sak.kn >> 24, sak.kn >> 16].forEach((b, i) => (salt[i] ^= b & 0xff));
  p.latest = { ...sak, salt: toHex(salt), rx: true, tx: false };
  const own = sciOf(iface);
  const [rxSsci, txSsci] = !xpn ? [0, 0] : p.peer!.sci > own ? [1, 2] : [2, 1]; // the highest SCI has SSCI 1
  const shared = { sak: sak.key, salt: p.latest.salt, octetsEncrypted: 0, octetsProtected: 0 };
  p.rxSa[sak.an] = { ...shared, ssci: rxSsci, nextPn: 1, lowestPn: 1, ok: 0, delayed: 0, late: 0, notValid: 0 };
  p.txSa[sak.an] = { ...shared, ssci: txSsci, nextPn: 1, pktsEncrypted: 0, pktsProtected: 0 };
  orchagent(device, now, `:- createMACsecSA: MACsec SA ${iface.name}:${p.peer!.sci}:${sak.an} is created.`);
  orchagent(device, now, `:- createMACsecSA: MACsec SA ${iface.name}:${own}:${sak.an} is created.`);
  if (p.encodingAn === undefined) startTransmit(device, iface, p, now);
}

function removePeer(device: Device, iface: NetInterface, p: MacsecPort, now: number): void {
  const gone = p.peer!;
  if (gone.live) {
    deleteSas(device, iface, p, p.latest, now);
    deleteSas(device, iface, p, p.old, now);
    p.latest = p.old = p.encodingAn = p.retireAt = undefined;
    p.keyServer = p.newSak = p.distributing = false;
    if (gone.keyServer) {
      p.mi = toHex(random(12)); // the server may still list us: a new identifier makes it start over
      p.mn = 0;
    }
  }
  p.peer = undefined;
}

// --- MKPDUs --------------------------------------------------------------------------

function keys(p: MacsecPort) {
  const cak = decodeCak(p.cfg.primary_cak);
  return { cak, ...deriveKeys(cak, fromHex(p.cfg.primary_ckn)) };
}

function generateSak(device: Device, iface: NetInterface, p: MacsecPort, now: number): void {
  if (p.distAt !== undefined && now - p.distAt < LIFE_MS) return;
  const nonce = random(p.cipher.endsWith("256") ? 32 : 16);
  const key = toHex(deriveSak(keys(p).cak, nonce, [p.peer!.mi, p.mi], p.kn));
  p.peer!.sakUsed = false;
  installSak(device, iface, p, { mi: p.mi, kn: p.kn, an: p.an, key }, now);
  p.kn += 1;
  p.an = (p.an + 1) % 4;
  p.distAt = now;
  p.newSak = false;
  p.distributing = true;
}

function sendMkpdu(ctx: SimContext, device: Device, iface: NetInterface, p: MacsecPort): void {
  const { kek, ick } = keys(p);
  const use = (k?: Sak) => k && { ...k, lpn: p.rxSa[k.an]?.lowestPn ?? 1 };
  const peer = p.peer && { mi: p.peer.mi, mn: p.peer.mn };
  const current = p.latest ?? p.old;
  p.mn += 1;
  const pdu: Mkpdu = {
    priority: Number(p.cfg.priority),
    keyServer: p.peer?.live ? p.keyServer : true,
    sci: sciOf(iface),
    mi: p.mi,
    mn: p.mn,
    ckn: p.cfg.primary_ckn.toLowerCase(),
    live: peer && p.peer!.live ? [peer] : [],
    potential: peer && !p.peer!.live ? [peer] : [],
    sakUse: current && { latest: use(p.latest), old: use(p.old) },
    distSak: p.distributing && current ? { an: current.an, confidentiality: encrypts(p), kn: current.kn, suite: p.cipher, wrapped: wrapSak(kek, fromHex(current.key)) } : undefined,
  };
  const payload = encodeMkpdu(pdu, ick, l2Of(iface.mac));
  transmitL2(ctx, device, iface, PAE_GROUP_MAC, EAPOL_ETHERTYPE, payload, summaryOf(pdu));
}

function summaryOf(m: Mkpdu): string {
  return `MKPDU MN ${m.mn}${m.keyServer ? ", key server" : ""}${m.live.length ? ", live peer" : m.potential.length ? ", potential peer" : ""}${m.distSak ? `, distributes SAK AN ${m.distSak.an}` : ""}`;
}

function receiveMkpdu(device: Device, iface: NetInterface, frame: Frame, now: number): void {
  const p = peekMacsecRuntime(device)?.ports[iface.name];
  const m = frame.rawL3 && decodeMkpdu(frame.rawL3);
  if (!p || !m) return;
  if (m.ckn !== p.cfg.primary_ckn.toLowerCase()) {
    p.rejected = "ckn"; // "Peer is not included in my CA - ignore MKPDU"
    return;
  }
  const { kek, ick } = keys(p);
  if (!checkIcv(frame.rawL3!, ick, l2Of(frame.ethernet.srcMac))) {
    if (p.rejected !== "icv") logEvent(device, now, "WARNING", "macsec#wpa_supplicant", "KaY: Computed ICV is not equal to Received ICV");
    p.rejected = "icv";
    return;
  }
  p.rejected = undefined;

  if (p.peer && p.peer.mi !== m.mi) {
    // The peer chose a new identifier (it restarted): let the old one time out sooner.
    p.peer.expire = Math.min(p.peer.expire, now + 1.5 * HELLO_MS);
    return;
  }
  if (p.peer && m.mn <= p.peer.mn) return; // replayed
  const peer: MacsecPeer = (p.peer ??= { mi: m.mi, mn: 0, sci: m.sci, priority: 0, keyServer: false, live: false, expire: now + LIFE_MS, sakUsed: false });
  Object.assign(peer, { mn: m.mn, sci: m.sci, priority: m.priority, keyServer: m.keyServer });

  if (!peer.live && [...m.live, ...m.potential].some((x) => x.mi === p.mi && x.mn >= p.mn - 1)) {
    peer.live = true;
    const mine = Number(p.cfg.priority) - peer.priority || (sciOf(iface) < peer.sci ? -1 : 1);
    p.keyServer = !peer.keyServer || mine < 0;
    p.newSak = p.keyServer;
  }
  if (!peer.live) return;
  peer.expire = now + LIFE_MS;

  // SAK use: the peer's state for our newest key.
  const theirs = m.sakUse?.latest?.rx ? m.sakUse.latest : m.sakUse?.old;
  const current = p.latest ?? p.old;
  if (theirs && current && theirs.mi === current.mi && theirs.kn === current.kn) {
    if (p.keyServer) {
      peer.sakUsed = true;
      p.distributing = false;
    }
    if (p.latest && !p.latest.tx && (p.keyServer || theirs.tx)) startTransmit(device, iface, p, now);
    if (p.keyServer && !isXpn(p.cipher) && theirs.lpn > PN_EXHAUSTION) p.newSak = true;
  }

  const d = m.distSak;
  if (d && !p.keyServer && !(current && current.mi === m.mi && current.kn === d.kn)) {
    const sak = unwrapSak(kek, d.wrapped);
    if (!sak) return;
    p.cipher = d.suite; // the key server's choice
    installSak(device, iface, p, { mi: m.mi, kn: d.kn, an: d.an, key: toHex(sak) }, now);
  }
}

// --- timers ----------------------------------------------------------------------------

function startPort(device: Device, iface: NetInterface, profile: string, now: number): MacsecPort {
  const cfg = { ...peekMacsec(device)!.profiles[profile] };
  logEvent(device, now, "NOTICE", "macsec#macsecmgrd", `:- enableMACsec: The MACsec profile '${profile}' on the port '${iface.name}' loading success`);
  return {
    profile, cfg, cipher: cfg.cipher_suite as CipherSuite, mi: toHex(random(12)), mn: 0, nextHello: now,
    keyServer: false, kn: 1, an: 0, newSak: false, distributing: false, txSa: {}, rxSa: {},
  };
}

/** macsecmgrd stops the port's wpa_supplicant, which takes its keys out of the chip. */
export function stopPort(device: Device, name: string, now: number): void {
  const ports = peekMacsecRuntime(device)?.ports;
  if (!ports?.[name]) return;
  logEvent(device, now, "NOTICE", "macsec#macsecmgrd", `:- disableMACsec: The MACsec profile '${ports[name].profile}' on the port '${name}' is removed`);
  delete ports[name];
}

function nextDue(device: Device, now: number): number | undefined {
  const ports = peekMacsecRuntime(device)?.ports;
  if (device.state === "down" || (!ports && !peekMacsec(device))) return undefined;
  const want = wanted(device);
  let due: number | undefined;
  const at = (t: number | undefined) => {
    if (t !== undefined && (due === undefined || t < due)) due = t;
  };
  for (const [name, p] of Object.entries(ports ?? {})) if (want.get(name) !== p.profile) at(now);
  for (const name of want.keys()) {
    const up = interfaceByName(device, name)?.operState === "up";
    const p = ports?.[name];
    if (!p) at(up ? now : undefined); // macsecmgrd waits for the port to come up
    else at(Math.min(up ? p.nextHello : p.peer?.expire ?? Infinity, p.retireAt ?? Infinity));
  }
  return due === Infinity ? undefined : due;
}

function tick(ctx: SimContext, device: Device, now: number): boolean {
  const rt = macsecRuntime(device);
  const want = wanted(device);
  for (const [name, p] of Object.entries(rt.ports)) {
    if (want.get(name) !== p.profile) stopPort(device, name, now);
  }
  for (const [name, profile] of want) {
    const iface = interfaceByName(device, name);
    if (!iface) continue;
    const up = iface.operState === "up";
    if (!rt.ports[name] && !up) continue;
    const p = (rt.ports[name] ??= startPort(device, iface, profile, now));
    if (p.retireAt !== undefined && now >= p.retireAt) retire(device, iface, p, now);
    if (p.peer && now >= p.peer.expire) removePeer(device, iface, p, now);
    if (!up || now < p.nextHello) continue;
    p.nextHello = now + HELLO_MS;
    if (p.keyServer) {
      const rekey = Number(p.cfg.rekey_period ?? 0) * 1000;
      const tx = p.encodingAn !== undefined ? p.txSa[p.encodingAn] : undefined;
      if ((rekey && p.distAt !== undefined && now - p.distAt > rekey) || (tx && !isXpn(p.cipher) && tx.nextPn > PN_EXHAUSTION)) p.newSak = true;
      if (p.newSak) generateSak(device, iface, p, now);
    }
    sendMkpdu(ctx, device, iface, p);
  }
  return true;
}

registerDaemon({
  id: "macsec",
  nextDue,
  tick,
  receiveL2(ctx, device, iface, frame) {
    if (frame.ethernet.typeCode !== EAPOL_ETHERTYPE) return false;
    receiveMkpdu(device, iface, frame, ctx.wallNow());
    return true;
  },
  describe(frame, verbose) {
    const raw = frame.rawL3;
    if (!raw) return undefined;
    if (frame.ethernet.typeCode === MACSEC_ETHERTYPE) {
      // tcpdump print-macsec.c fields.
      const t = parseSecTag(raw);
      const sci = t?.sci && `${t.sci.slice(0, 12).match(/../g)!.join(":")}-${t.sci.slice(12)}`;
      return t && `MACsec, an ${t.an}, pn ${t.pn}, flags [${t.encrypted ? "encrypted" : "none"}], sl ${t.shortLength}${sci ? `, sci ${sci}` : ""}, length ${raw.length}`;
    }
    const m = frame.ethernet.typeCode === EAPOL_ETHERTYPE ? decodeMkpdu(raw) : undefined;
    if (!m) return undefined;
    const head = `EAPOL, MKA (5) v${raw[0]}, len ${(raw[2] << 8) | raw[3]}, ${summaryOf(m)}`;
    if (!verbose) return head;
    const peers = [...m.live.map((x) => `live ${x.mi} MN ${x.mn}`), ...m.potential.map((x) => `potential ${x.mi} MN ${x.mn}`)];
    return [head, `\tpriority ${m.priority}, SCI ${m.sci}, MI ${m.mi}, CKN ${m.ckn}`, ...peers.map((x) => `\tpeer ${x}`)].join("\n");
  },
});
