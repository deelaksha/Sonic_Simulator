/** MACsec: cryptography against published vectors, MKA and SecTAG bytes, and the lab end to end. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDecipheriv, createHash } from "crypto";
import "../lib/commands/sonic-cli/features";
import { Aes, aesCmac, aesUnwrap, aesWrap, gcmDecrypt, gcmEncrypt } from "../lib/protocols/macsec-crypto";
import { MacsecPort, decodeCak, encodeCak, fromHex, parseSecTag, peekMacsecRuntime, toHex } from "../lib/protocols/macsec";
import { checkIcv, decodeMkpdu, deriveKeys, unwrapSak } from "../lib/protocols/macsec-mka";
import { LAB_CAK, LAB_CKN } from "../lib/labs/macsec-lab";
import { Simulation, SimEvent } from "../lib/engine";
import { Frame, describeFrame } from "../lib/models/packet";
import { interfaceByName } from "../lib/models/device";
import { frameToBytes } from "../lib/sflow/wire";
import { peekDrops } from "../lib/control/drops";
import { keyspace } from "../lib/sonicdb/project";
import { formatPacket } from "../lib/commands/tcpdump";
import { mtuOf } from "../lib/models/mtu";
import { resetAll } from "./helpers";
import { S, advance, byName, out } from "./control-helpers";

const h = (s: string) => fromHex(s.replace(/\s/g, ""));

describe("cryptography", () => {
  it("AES-256 block (FIPS 197 C.3) both ways", () => {
    const aes = new Aes(h("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"));
    const c = aes.encrypt(h("00112233445566778899aabbccddeeff"));
    expect(toHex(c)).toBe("8ea2b7ca516745bfeafc49904b496089");
    expect(toHex(aes.decrypt(c))).toBe("00112233445566778899aabbccddeeff");
  });

  it("AES-CMAC (RFC 4493 section 4; SP 800-38B D.3 for AES-256)", () => {
    const k = h("2b7e151628aed2a6abf7158809cf4f3c");
    const m = h("6bc1bee22e409f96e93d7e117393172a ae2d8a571e03ac9c9eb76fac45af8e51 30c81c46a35ce411e5fbc1191a0a52ef f69f2445df4f9b17ad2b417be66c3710");
    expect(toHex(aesCmac(k, []))).toBe("bb1d6929e95937287fa37d129b756746");
    expect(toHex(aesCmac(k, m.slice(0, 16)))).toBe("070a16b46b4d4144f79bdd9dd04a287c");
    expect(toHex(aesCmac(k, m.slice(0, 40)))).toBe("dfa66747de9ae63030ca32611497c827");
    expect(toHex(aesCmac(k, m))).toBe("51f0bebf7e3b9d92fc49741779363cfe");
    const k256 = h("603deb1015ca71be2b73aef0857d7781 1f352c073b6108d72d9810a30914dff4");
    expect(toHex(aesCmac(k256, m.slice(0, 16)))).toBe("28a7023f452e8f82bd4bf28d8c37c35c");
  });

  it("AES key wrap (RFC 3394 sections 4.1, 4.3 and 4.6)", () => {
    const kek = h("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const data = h("00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f");
    for (const [k, d, c] of [
      [kek.slice(0, 16), data.slice(0, 16), "1fa68b0a8112b447aef34bd8fb5a7b829d3e862371d2cfe5"],
      [kek, data.slice(0, 16), "64e8c3f9ce0f5ba263e9777905818a2a93c8191e7d6e8ae7"],
      [kek, data, "28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21"],
    ] as [number[], number[], string][]) {
      expect(toHex(aesWrap(k, d))).toBe(c);
      expect(aesUnwrap(k, h(c))).toEqual(d);
      expect(aesUnwrap(k, h(c).map((b, i) => (i === 9 ? b ^ 1 : b)))).toBeUndefined();
    }
  });

  it("AES-GCM (GCM specification, test case 4)", () => {
    const aes = new Aes(h("feffe9928665731c6d6a8f9467308308"));
    const iv = h("cafebabefacedbaddecaf888");
    const aad = h("feedfacedeadbeeffeedfacedeadbeefabaddad2");
    const p = h("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39");
    const g = gcmEncrypt(aes, iv, aad, p);
    expect(toHex(g.cipher)).toBe("42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091");
    expect(toHex(g.tag)).toBe("5bc94fbc3221a5db94fae95ae7121a47");
    expect(gcmDecrypt(aes, iv, aad, g.cipher, g.tag)).toEqual(p);
    expect(gcmDecrypt(aes, iv, aad, g.cipher, [...g.tag.slice(0, 15), 0])).toBeUndefined();
  });

  it("IEEE 802.1AE Annex C: 54-byte integrity and 60-byte confidentiality, AES-128 and AES-256", () => {
    const k128 = h("ad7a2bd03eac835a6f620fdcb506b345");
    const k256 = h("e3c08a8f06c6e3ad95a70557b23f75483ce33021a9c72b7025666204c69c0b72");
    const iv = h("12153524c0895e81b2c28465");
    const auth = h("d609b1f056637a0d46df998d88e5222ab2c2846512153524c0895e81 08000f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30313233340001");
    expect(toHex(gcmEncrypt(new Aes(k128), iv, auth, []).tag)).toBe("f09478a9b09007d06f46e9b6a1da25dd");
    expect(toHex(gcmEncrypt(new Aes(k256), iv, auth, []).tag)).toBe("2f0bc5af409e06d609ea8b7d0fa5ea50");
    const head = h("d609b1f056637a0d46df998d88e52e00b2c2846512153524c0895e81");
    const text = h("08000f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a0002");
    const a = gcmEncrypt(new Aes(k128), iv, head, text);
    expect(toHex(a.cipher)).toBe("701afa1cc039c0d765128a665dab69243899bf7318ccdc81c9931da17fbe8edd7d17cb8b4c26fc81e3284f2b7fba713d");
    expect(toHex(a.tag)).toBe("4f8d55e7d3f06fd5a13c0c29b9d5b880");
    expect(toHex(gcmEncrypt(new Aes(k256), iv, head, text).tag)).toBe("5ca597cdbb3edb8d1a1151ea0af7b436");
  });

  it("decodes the CAK the way macsecmgrd does", () => {
    const cak = toHex(decodeCak(LAB_CAK));
    expect(cak).toMatch(/^[0-9a-f]{32}$/);
    expect(encodeCak(cak, Number(LAB_CAK.slice(0, 2)))).toBe(LAB_CAK);
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 19, 9, 0, 0));
  resetAll();
});
afterEach(() => vi.useRealTimers());

const sh = (dev: string, cmd: string) => out(S().execCommand(byName(dev).id, cmd));
const port = (sw: string): MacsecPort | undefined => peekMacsecRuntime(byName(sw))?.ports.Ethernet4;
const drops = (sw: string) => peekDrops(byName(sw))?.Ethernet4 ?? {};

/** Ping on a copy of the network; the events carry what was on every cable. */
function ping(size = 56): { received: number; events: SimEvent[]; sim: Simulation } {
  const net = structuredClone(S().network);
  const sim = new Simulation(net, { wallBase: Date.now() });
  const r = sim.runPing(byName("PC1").id, "192.168.10.12", { count: 2, size });
  return { received: r.received, events: sim.events, sim };
}
const onUplink = (events: SimEvent[]) => events.filter((e) => e.type === "FRAME_SENT" && e.interfaceName === "Ethernet4").map((e) => e.frame!);

function lab(): void {
  S().loadFeatureLab("macsec");
  advance(5000, 500);
}

/** Give both ends (or one) another profile. */
function reprofile(sws: string[], opts: string): void {
  for (const sw of sws) {
    sh(sw, `sudo config macsec port del Ethernet4`);
    sh(sw, `sudo config macsec profile del uplink`);
    expect(sh(sw, `sudo config macsec profile add uplink ${opts}`)).toBe("");
    sh(sw, `sudo config macsec port add Ethernet4 uplink`);
  }
  advance(20_000, 500);
}
const KEYS = `--primary_cak ${LAB_CAK} --primary_ckn ${LAB_CKN}`;

describe("a protected link", () => {
  it("agrees on a key, encrypts everything but EAPOL, and the hosts reach each other", () => {
    lab();
    expect(port("SW1")).toMatchObject({ keyServer: true, encodingAn: 0 });
    expect(port("SW2")).toMatchObject({ keyServer: false, encodingAn: 0 });
    expect(port("SW2")!.txSa[0].sak).toBe(port("SW1")!.txSa[0].sak);

    const { received, events } = ping();
    expect(received).toBe(2);
    const frames = onUplink(events);
    expect(frames.length).toBeGreaterThan(0);
    for (const f of frames) {
      expect(f.ethernet.typeCode).toBe(0x88e5);
      expect(f.ipv4 ?? f.icmp ?? f.arp ?? f.vlan).toBeUndefined();
    }
  });

  it("the bytes on the cable: Node's own GCM opens them, and finds the 802.1Q tag and the ICMP packet", () => {
    lab();
    const { events } = ping();
    const sent = events.filter((e) => e.type === "FRAME_SENT" && e.deviceId === byName("SW1").id && e.interfaceName === "Ethernet4" && e.clear?.icmp)[0];
    const wire = frameToBytes(sent.frame!);
    const clear = frameToBytes(sent.clear!);
    expect(wire.length).toBe(clear.length + 32);
    expect(sent.frame!.meta.sizeBytes).toBe(sent.clear!.meta.sizeBytes + 32);
    expect(toHex(wire.slice(12, 14))).toBe("88e5");
    expect(wire[14]).toBe(0x2c); // SC, E, C, AN 0
    expect(wire[15]).toBe(0); // data of 48 bytes or more
    const sci = toHex(wire.slice(20, 28));
    expect(sci).toBe(`${interfaceByName(byName("SW1"), "Ethernet4")!.mac.replace(/:/g, "").toLowerCase()}0001`);
    const d = createDecipheriv("aes-128-gcm", Buffer.from(port("SW1")!.txSa[0].sak, "hex"), Buffer.concat([wire.slice(20, 28), wire.slice(16, 20)]));
    d.setAAD(wire.slice(0, 28));
    d.setAuthTag(wire.slice(-16));
    const plain = Buffer.concat([d.update(wire.slice(28, -16)), d.final()]);
    expect(toHex(plain)).toBe(toHex(clear.slice(12)));
    expect(toHex(plain.subarray(0, 6))).toBe("8100000a0800"); // VLAN 10, IPv4
    expect(plain[6 + 9]).toBe(1); // ICMP
    expect(describeFrame(sent.frame!).map((l) => l.title)).toContain("802.1AE Security Tag (MACsec)");
  });

  it("packet numbers and counters follow the real packets, and sonic-clear starts them again", () => {
    lab();
    const before = port("SW1")!.txSa[0].nextPn;
    sh("PC1", "ping -c 3 192.168.10.12");
    const tx = port("SW1")!.txSa[0], rx = port("SW2")!.rxSa[0];
    expect(tx.nextPn).toBeGreaterThanOrEqual(before + 3);
    expect(tx.pktsEncrypted).toBe(tx.nextPn - 1);
    expect(rx).toMatchObject({ ok: tx.pktsEncrypted, octetsEncrypted: tx.octetsEncrypted, notValid: 0, late: 0, nextPn: tx.nextPn });
    const db = keyspace(byName("SW1"), "COUNTERS_DB");
    const id = Object.entries(db.get("COUNTERS_MACSEC_SA_TX_NAME_MAP")!)[0][1];
    expect(db.get(`COUNTERS:${id}`)).toMatchObject({ SAI_MACSEC_SA_ATTR_CURRENT_XPN: String(tx.nextPn), SAI_MACSEC_SA_STAT_OUT_PKTS_ENCRYPTED: String(tx.pktsEncrypted) });

    const ok = () => /SAI_MACSEC_SA_STAT_OUT_PKTS_ENCRYPTED\s+(\d+)/.exec(sh("SW1", "show macsec Ethernet4"))![1];
    expect(Number(ok())).toBe(tx.pktsEncrypted);
    expect(sh("SW1", "sonic-clear macsec")).toBe("Clear MACsec counters");
    expect(Number(ok())).toBe(port("SW1")!.txSa[0].pktsEncrypted - tx.pktsEncrypted);
    expect(sh("SW1", "show macsec")).toMatch(/^Last cached time was 2026-11-19/);
    expect(sh("SW1", "sonic-clear macsec --clean-cache true")).toBe("Cleaned cache");
    expect(Number(ok())).toBeGreaterThanOrEqual(tx.pktsEncrypted);
  });

  it("a full-size packet still passes: the port MTU is the MTU of the clear frame", () => {
    lab();
    for (const sw of ["SW1", "SW2"]) sh(sw, "sudo config interface mtu Ethernet4 1500");
    advance(8000, 500);
    expect(mtuOf(byName("SW1"), interfaceByName(byName("SW1"), "Ethernet4")!)).toBe(1500);
    const { received, events } = ping(1472);
    expect(received).toBe(2);
    expect(Math.max(...onUplink(events).map((f) => f.meta.sizeBytes))).toBe(14 + 4 + 1500 + 4 + 32);
  });

  it("port captures show the clear frame and the MKA packets; a host never sees either", () => {
    lab();
    const { sim } = ping();
    const at = (dev: string, name: string) => sim.captures.filter((c) => c.deviceId === byName(dev).id && c.interfaceId === interfaceByName(byName(dev), name)!.id);
    expect(at("SW2", "Ethernet4").some((c) => c.dir === "rx" && c.frame.icmp)).toBe(true);
    expect(at("SW2", "Ethernet4").some((c) => c.frame.ethernet.typeCode === 0x88e5)).toBe(false);
    const mka = S().captures.filter((c) => c.frame.ethernet.typeCode === 0x888e);
    expect(formatPacket(mka[mka.length - 1].frame)[0]).toMatch(/^EAPOL, MKA \(5\) v3, len \d+, MKPDU MN \d+/);
    expect(mka.some((c) => c.deviceId === byName("PC1").id)).toBe(false);
  });
});

describe("MKPDU bytes", () => {
  it("decode independently, carry a CMAC over the whole frame, and the wrapped SAK opens with the KEK", () => {
    S().loadFeatureLab("macsec");
    advance(5000, 500);
    const from = byName("SW1").id;
    const pdus = S().captures.filter((c) => c.deviceId === from && c.dir === "tx" && c.frame.ethernet.typeCode === 0x888e).map((c) => c.frame);
    const dist = pdus.find((f) => decodeMkpdu(f.rawL3!)!.distSak)!;
    const b = dist.rawL3!;
    expect(dist.ethernet.dstMac).toBe("01:80:C2:00:00:03");
    expect(b.slice(0, 2)).toEqual([3, 5]); // EAPOL version 3, type MKA
    expect((b[2] << 8) | b[3]).toBe(b.length - 4);
    // Basic parameter set: version 1, priority 10, key server + MACsec desired + capability 2, length 28 + CKN.
    expect(b.slice(4, 8)).toEqual([1, 10, 0xe0, 28 + 16]);
    expect(b.slice(32, 36)).toEqual([0x00, 0x80, 0xc2, 0x01]);
    expect(toHex(b.slice(36, 52))).toBe(LAB_CKN);
    // Live peer list with SW2's identifier, then SAK use (40 bytes), then the distributed SAK (28 bytes).
    expect(b.slice(52, 56)).toEqual([1, 0, 0, 16]);
    expect(b[72]).toBe(3);
    expect(b[75]).toBe(40);
    expect(b.slice(116, 120)).toEqual([4, 0x10, 0, 28]);
    const { kek, ick } = deriveKeys(decodeCak(LAB_CAK), h(LAB_CKN));
    expect(toHex(unwrapSak(kek, b.slice(124, 148))!)).toBe(port("SW1")!.txSa[0].sak);
    const l2 = [...frameToBytes(dist).slice(0, 14)];
    expect(b.slice(-16)).toEqual(aesCmac(ick, [...l2, ...b.slice(0, -16)]));
    expect(checkIcv(b, ick, l2)).toBe(true);
    expect(checkIcv(b.map((x, i) => (i === 40 ? x ^ 1 : x)), ick, l2)).toBe(false);
  });
});

describe("when the ends do not agree", () => {
  for (const [what, keys, why] of [
    ["another CAK", `--primary_cak ${encodeCak("00112233445566778899aabbccddeeff")} --primary_ckn ${LAB_CKN}`, /fail the ICV check: another CAK/],
    ["another CKN", `--primary_cak ${LAB_CAK} --primary_ckn 99999999999999999999999999999999`, /name another CKN/],
  ] as const) {
    it(`${what}: nothing but EAPOL passes, and the drop says why`, () => {
      lab();
      reprofile(["SW2"], keys);
      expect(port("SW1")!.encodingAn).toBeUndefined();
      const { received, events } = ping();
      expect(received).toBe(0);
      expect(onUplink(events)).toEqual([]);
      const drop = events.find((e) => e.type === "FRAME_DROPPED" && e.interfaceName === "Ethernet4")!;
      expect(drop.message).toMatch(/MACsec port is not secured/);
      expect(drop.message).toMatch(why);
      sh("PC1", "ping -c 1 192.168.10.12");
      expect(drops("SW1").MACSEC_EGRESS_NOT_SECURED).toBeGreaterThan(0);
      expect(sh("SW1", "show macsec Ethernet4")).toMatch(/enable\s+false/);
      expect(sh("SW1", "show macsec Ethernet4")).not.toMatch(/Ingress SC/);
    });
  }

  it("a peer without MACsec: its clear frames are not accepted, and the protected port sends none", () => {
    lab();
    sh("SW2", "sudo config macsec port del Ethernet4");
    expect(ping().received).toBe(0);
    advance(500);
    // Within 6 s SW1 still has its keys: SW2's clear frames fail there for want of a SecTAG.
    S().execCommand(byName("PC2").id, "ping -c 1 192.168.10.11");
    expect(drops("SW1").MACSEC_NO_TAG).toBeGreaterThan(0);
    advance(8000, 500);
    expect(port("SW1")!.encodingAn).toBeUndefined();
    expect(port("SW1")!.txSa).toEqual({});
    S().execCommand(byName("PC2").id, "ping -c 1 192.168.10.11");
    expect(drops("SW1").MACSEC_NOT_SECURED).toBeGreaterThan(0);
  });
});

describe("the receiver's checks", () => {
  /** Deliver a changed copy of a real protected frame to SW2. */
  function tampered(change: (raw: number[]) => void, times = 1): string[] {
    const net = S().network;
    const sim = new Simulation(net, { wallBase: Date.now() });
    const frame = onUplink(ping().events).find((f) => f.ethernet.srcMac === interfaceByName(byName("PC1"), "eth0")!.mac)!;
    const f = structuredClone(frame);
    change(f.rawL3!);
    for (let i = 0; i < times; i++) (sim as unknown as { deliverToDevice(d: string, i: string, f: Frame): void }).deliverToDevice(byName("SW2").id, interfaceByName(byName("SW2"), "Ethernet4")!.id, structuredClone(f));
    return sim.events.filter((e) => e.type === "FRAME_DROPPED").map((e) => e.message);
  }

  it("drops a changed frame (IN_PKTS_NOT_VALID) and an unknown AN", () => {
    lab();
    expect(tampered((r) => (r[30] ^= 1))[0]).toMatch(/ICV check failed \(AN 0, PN \d+\)/);
    expect(port("SW2")!.rxSa[0].notValid).toBe(1);
    expect(drops("SW2").MACSEC_ICV).toBe(1);
    expect(tampered((r) => (r[0] |= 3))[0]).toMatch(/no receive SA .* AN 3/);
  });

  it("drops a replayed frame only with replay protection", () => {
    lab();
    expect(tampered(() => {}, 2)).toEqual([]);
    expect(port("SW2")!.rxSa[0].delayed).toBe(1);
    reprofile(["SW1", "SW2"], `${KEYS} --enable_replay_protect --replay_window 1`);
    expect(port("SW2")!.cfg).toMatchObject({ enable_replay_protect: "true", replay_window: "1" });
    sh("PC1", "ping -c 3 192.168.10.12");
    // The copy of the network sends the next PN; delivered here three times, then followed by older ones.
    const lowest = port("SW2")!.rxSa[port("SW2")!.encodingAn!].lowestPn;
    const msgs = tampered((r) => ([r[2], r[3], r[4], r[5]] = [0, 0, 0, 1]));
    expect(msgs[0]).toBe(`SW2 Ethernet4: MACsec: replayed or late packet number 1 (lowest acceptable ${lowest}) — frame dropped`);
    expect(drops("SW2").MACSEC_REPLAY).toBe(1);
  });
});

describe("profiles", () => {
  it("integrity_only: the frame is readable on the cable and still protected", () => {
    lab();
    reprofile(["SW1", "SW2"], `${KEYS} --policy integrity_only`);
    const { received, events } = ping();
    expect(received).toBe(2);
    const e = events.find((x) => x.type === "FRAME_SENT" && x.interfaceName === "Ethernet4" && x.clear?.icmp)!;
    const t = parseSecTag(e.frame!.rawL3!)!;
    expect(t.encrypted).toBe(false);
    expect(toHex(t.data)).toBe(toHex(frameToBytes(e.clear!).slice(12)));
    const sw = port(e.deviceName)!;
    expect(Object.values(sw.txSa)[0]).toMatchObject({ pktsEncrypted: 0 });
    expect(Object.values(sw.txSa)[0].pktsProtected).toBeGreaterThanOrEqual(0);
  });

  it("without the SCI the tag is 8 bytes shorter", () => {
    lab();
    reprofile(["SW1", "SW2"], `${KEYS} --no_send_sci`);
    const { received, events } = ping();
    expect(received).toBe(2);
    const e = events.find((x) => x.type === "FRAME_SENT" && x.interfaceName === "Ethernet4")!;
    expect(e.frame!.meta.sizeBytes).toBe(e.clear!.meta.sizeBytes + 24);
    expect(parseSecTag(e.frame!.rawL3!)!.sci).toBeUndefined();
  });

  it("AES-256 and extended packet numbers", () => {
    lab();
    const cak = encodeCak("00112233445566778899aabbccddeeff".repeat(2));
    reprofile(["SW1", "SW2"], `--cipher_suite GCM-AES-XPN-256 --primary_cak ${cak} --primary_ckn ${LAB_CKN}`);
    expect(ping().received).toBe(2);
    const sa = Object.values(port("SW1")!.txSa)[0];
    expect(sa.sak).toHaveLength(64);
    expect(sa.salt).toMatch(/^[0-9a-f]{24}$/);
    const rx = Object.values(port("SW2")!.rxSa)[0];
    expect([sa.ssci, Object.values(port("SW2")!.txSa)[0].ssci].sort()).toEqual([1, 2]);
    expect(rx.ssci).toBe(sa.ssci);
    // The frame carries 32 bits; the receiver knows the rest.
    sa.nextPn = 2 ** 32 + 5;
    rx.nextPn = rx.lowestPn = 2 ** 32 - 1;
    expect(ping().received).toBe(2);
  });

  it("the lower priority value is key server, then the lower MAC", () => {
    lab();
    reprofile(["SW2"], `${KEYS} --priority 1`);
    expect(port("SW2")!.keyServer).toBe(true);
    expect(port("SW1")!.keyServer).toBe(false);
    reprofile(["SW1", "SW2"], KEYS);
    const [a, b] = ["SW1", "SW2"].map((s) => interfaceByName(byName(s), "Ethernet4")!.mac);
    expect(port("SW1")!.keyServer).toBe(a < b);
    expect(ping().received).toBe(2);
  });

  it("rekey_period replaces the SAK under the next AN without losing a packet", () => {
    lab();
    reprofile(["SW1", "SW2"], `${KEYS} --rekey_period 10`);
    const seen = new Set<string>();
    for (let t = 0; t < 60; t++) {
      advance(1000, 500);
      seen.add(Object.values(port("SW1")!.txSa).map((s) => s.sak).join());
      expect(ping().received, `second ${t}`).toBe(2);
    }
    expect(seen.size).toBeGreaterThan(4);
    expect(Object.keys(port("SW1")!.txSa).length).toBeLessThanOrEqual(2);
  });
});

describe("Click", () => {
  it("validates what the real plugin validates", () => {
    lab();
    const add = (o: string) => sh("SW1", `sudo config macsec profile add p2 ${o}`);
    expect(add(`--primary_cak 1234 --primary_ckn ${LAB_CKN}`)).toMatch(/Error: Expect the length of CAK is 66, but got 4$/);
    expect(add(`--primary_cak ${"z".repeat(66)} --primary_ckn ${LAB_CKN}`)).toMatch(/Error: Expect the primary_cak is valid hex string$/);
    expect(add(`--primary_ckn ${LAB_CKN}`)).toMatch(/Error: Missing option "--primary_cak"/);
    expect(add(`${KEYS} --priority 256`)).toMatch(/256 is not in the valid range of 0 to 255/);
    expect(add(`${KEYS} --cipher_suite GCM-AES-512`)).toMatch(/invalid choice: GCM-AES-512/);
    expect(sh("SW1", `sudo config macsec profile add uplink ${KEYS}`)).toMatch(/Error: uplink already exists$/);
    expect(sh("SW1", "sudo config macsec profile del uplink")).toMatch(/Error: uplink is being used by port Ethernet4, Please remove the MACsec from the port firstly$/);
    expect(sh("SW1", "sudo config macsec port add Ethernet5 nope")).toMatch(/Error: profile nope doesn't exist$/);
    expect(sh("SW1", "sudo config macsec port add Ethernet99 uplink")).toMatch(/Error: port Ethernet99 doesn't exist$/);
    expect(sh("SW1", "sudo config macsec port del Ethernet5")).toBe("port Ethernet5 has no configured macsec profile");
  });

  it("show macsec has the layout of show_macsec.py", () => {
    lab();
    const s = sh("SW1", "show macsec Ethernet4").split("\n");
    expect(s[0]).toBe("MACsec port(Ethernet4)");
    expect(s[1]).toBe("---------------------  -----------");
    expect(s[2]).toBe("cipher_suite           GCM-AES-128");
    const sci = `${interfaceByName(byName("SW1"), "Ethernet4")!.mac.replace(/:/g, "").toLowerCase()}0001`;
    expect(s).toContain(`\tMACsec Egress SC (${sci})`);
    expect(s).toContain("\tencoding_an  0");
    expect(s).toContain("\t\tMACsec Egress SA (0)");
    expect(s).toContain("\t\tMACsec Ingress SA (0)");
    expect(sh("SW1", "show macsec --profile")).not.toMatch(/cak/);
    expect(sh("SW1", "show macsec --profile")).toMatch(/^MACsec profile : uplink\n\t/);
    expect(sh("SW1", "show macsec Ethernet5")).toBe("");
  });

  it("needs the macsec container: with the feature disabled the port is not protected", () => {
    lab();
    for (const sw of ["SW1", "SW2"]) sh(sw, "sudo config feature state macsec disabled");
    advance(8000, 500);
    expect(port("SW1")).toBeUndefined();
    const { received, events } = ping();
    expect(received).toBe(2);
    expect(onUplink(events).every((f) => f.ethernet.typeCode !== 0x88e5)).toBe(true);
  });
});

describe("databases and persistence", () => {
  it("CONFIG_DB, APPL_DB, STATE_DB and ASIC_DB rows appear, and all go when MACsec is removed", () => {
    lab();
    const sw = () => byName("SW1");
    expect(keyspace(sw(), "CONFIG_DB").get("MACSEC_PROFILE|uplink")).toEqual({ priority: "10", cipher_suite: "GCM-AES-128", primary_cak: LAB_CAK, primary_ckn: LAB_CKN, policy: "security", send_sci: "true" });
    expect(keyspace(sw(), "CONFIG_DB").get("PORT|Ethernet4")!.macsec).toBe("uplink");
    const appl = keyspace(sw(), "APPL_DB");
    expect(appl.get("MACSEC_PORT_TABLE:Ethernet4")).toMatchObject({ enable: "true", enable_encrypt: "true", enable_replay_protect: "false" });
    const sa = [...appl.entries()].find(([k]) => k.startsWith("MACSEC_EGRESS_SA_TABLE:Ethernet4:"))![1];
    expect(sa.sak).toBe(port("SW1")!.txSa[0].sak.toUpperCase());
    expect(sa.auth_key).toBe(toHex(new Aes(h(sa.sak)).encrypt(new Uint8Array(16))).toUpperCase());
    expect([...keyspace(sw(), "STATE_DB").keys()].filter((k) => /^MACSEC_(E|IN)GRESS_SA_TABLE\|Ethernet4\|/.test(k))).toHaveLength(2);
    const asic = () => [...keyspace(sw(), "ASIC_DB").keys()].filter((k) => k.includes("OBJECT_TYPE_MACSEC"));
    for (const t of ["MACSEC:", "MACSEC_PORT:", "MACSEC_FLOW:", "MACSEC_SC:", "MACSEC_SA:"]) expect(asic().filter((k) => k.includes(`_TYPE_${t}`)), t).toHaveLength(2);

    for (const s of ["SW1", "SW2"]) {
      sh(s, "sudo config macsec port del Ethernet4");
      expect(sh(s, "sudo config macsec profile del uplink")).toBe("");
    }
    advance(1000);
    for (const db of ["CONFIG_DB", "APPL_DB", "STATE_DB", "ASIC_DB", "COUNTERS_DB"] as const) {
      expect([...keyspace(sw(), db).keys()].filter((k) => /macsec/i.test(k) && k !== "COPP_TABLE:macsec"), db).toEqual([]);
    }
    expect(keyspace(sw(), "CONFIG_DB").get("PORT|Ethernet4")!.macsec).toBeUndefined();
    const { received, events } = ping();
    expect(received).toBe(2);
    expect(onUplink(events)[0].ethernet.typeCode).not.toBe(0x88e5);
  });

  it("config save / reload and lab export bring the link back with new keys", () => {
    lab();
    const old = port("SW1")!.txSa[0].sak;
    sh("SW1", "sudo config save -y");
    sh("SW1", "sudo config reload -y");
    advance(20_000, 500);
    expect(port("SW1")!.encodingAn).toBeDefined();
    expect(Object.values(port("SW1")!.txSa)[0].sak).not.toBe(old);
    expect(ping().received).toBe(2);
    const json = S().exportLab();
    resetAll();
    expect(S().importLab(json)).toBe(true);
    advance(20_000, 500);
    expect(ping().received).toBe(2);
  });

  it("a cable that is pulled for longer than the MKA life time needs a new key", () => {
    lab();
    const old = port("SW1")!.txSa[0].sak;
    S().setAdminState(byName("SW2").id, interfaceByName(byName("SW2"), "Ethernet4")!.id, false);
    advance(10_000, 500);
    expect(port("SW1")!.encodingAn).toBeUndefined();
    S().setAdminState(byName("SW2").id, interfaceByName(byName("SW2"), "Ethernet4")!.id, true);
    advance(20_000, 500);
    expect(ping().received).toBe(2);
    expect(createHash("sha1").update(Object.values(port("SW1")!.txSa)[0].sak).digest("hex")).not.toBe(createHash("sha1").update(old).digest("hex"));
  });
});

describe("a PortChannel of protected members", () => {
  it("LACP runs inside MACsec: members join once their ports are secured", () => {
    lab();
    for (const sw of ["SW1", "SW2"]) {
      sh(sw, "sudo config vlan member del 10 Ethernet4");
      sh(sw, "sudo config portchannel add PortChannel1");
      sh(sw, "sudo config portchannel member add PortChannel1 Ethernet4");
      sh(sw, "sudo config vlan member add 10 PortChannel1");
    }
    advance(40_000, 500);
    expect(interfaceByName(byName("SW1"), "PortChannel1")!.operState).toBe("up");
    const { received, events } = ping();
    expect(received).toBe(2);
    expect(onUplink(events).every((f) => f.ethernet.typeCode === 0x88e5)).toBe(true);
    reprofile(["SW2"], `--primary_cak ${encodeCak("00112233445566778899aabbccddeeff")} --primary_ckn ${LAB_CKN}`);
    advance(120_000, 1000);
    expect(interfaceByName(byName("SW1"), "PortChannel1")!.operState).toBe("down");
  });
});
