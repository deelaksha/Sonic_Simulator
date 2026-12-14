/**
 * IPv4 fragmentation and reassembly (RFC 791 §2.3, §3.2). Fragments carry the
 * real bytes of the original packet, so lengths, offsets and checksums on the
 * wire agree; only the first one carries the TCP/UDP/ICMP header.
 */
import { Device } from "../models/device";
import { Frame } from "../models/packet";
import { DOT1Q_BYTES, ETH_FCS_BYTES, ETH_HEADER_BYTES, MIN_FRAME_BYTES } from "./ethernet";
import { frameToBytes, inetChecksum } from "../sflow/wire";
import { nextFrameId } from "../engine/ids";

/** Length of the IP packet in a frame (Ethernet padding of small frames included for packets kept as fields). */
export function l3Length(f: Frame): number {
  return f.rawL3?.length ?? f.meta.sizeBytes - ETH_HEADER_BYTES - ETH_FCS_BYTES - (f.vlan ? DOT1Q_BYTES : 0);
}

const isFragment = (f: Frame) => !!f.ipv4 && (!!f.ipv4.moreFragments || !!f.ipv4.fragmentOffset);

/** The IPv4 packet of a frame as bytes, without Ethernet padding. */
function packetBytes(f: Frame): { header: number[]; data: number[] } {
  const b = Array.from(frameToBytes(f)).slice(ETH_HEADER_BYTES + (f.vlan ? DOT1Q_BYTES : 0));
  const ihl = (b[0] & 0x0f) * 4;
  return { header: b.slice(0, ihl), data: b.slice(ihl, (b[2] << 8) | b[3]) };
}

function withHeader(f: Frame, header: number[], data: number[], ip: { identification: number; offset: number; more: boolean; df: boolean }): Frame {
  const h = [...header];
  const total = h.length + data.length;
  [h[2], h[3]] = [total >> 8, total & 0xff];
  [h[4], h[5]] = [ip.identification >> 8, ip.identification & 0xff];
  const word = (ip.df ? 0x4000 : 0) | (ip.more ? 0x2000 : 0) | (ip.offset >> 3);
  [h[6], h[7]] = [word >> 8, word & 0xff];
  h[10] = h[11] = 0;
  const ck = inetChecksum(h);
  [h[10], h[11]] = [ck >> 8, ck & 0xff];
  return {
    ...f,
    ipv4: { ...f.ipv4!, identification: ip.identification, dontFragment: ip.df, moreFragments: ip.more || undefined, fragmentOffset: ip.offset || undefined },
    rawL3: [...h, ...data],
    meta: { ...f.meta, sizeBytes: Math.max(MIN_FRAME_BYTES, ETH_HEADER_BYTES + total + ETH_FCS_BYTES) },
  };
}

/** Cut an (untagged) frame's IPv4 packet into pieces that fit `mtu`. */
export function fragmentIpv4(f: Frame, mtu: number): Frame[] {
  const { header, data } = packetBytes(f);
  const step = (mtu - header.length) & ~7; // every piece but the last is a multiple of 8 bytes
  const start = f.ipv4!.fragmentOffset ?? 0;
  // A packet sent with DF has no identification of its own (RFC 6864); fragments need one.
  const identification = f.ipv4!.identification || (parseInt(f.id.replace(/\D/g, ""), 10) & 0xffff) || 1;
  const out: Frame[] = [];
  for (let at = 0; at < data.length; at += step) {
    const last = at + step >= data.length;
    const piece = withHeader(f, header, data.slice(at, at + step), { identification, offset: start + at, more: !last || !!f.ipv4!.moreFragments, df: false });
    const n = out.length + 1;
    piece.id = nextFrameId();
    piece.meta.packetId = `${f.meta.packetId ?? f.id}/${n}`;
    piece.meta.summary = `${f.meta.summary} (fragment ${n}, offset ${start + at})`;
    if (start + at > 0) for (const l of ["icmp", "udp", "tcp", "ntp", "dhcp", "dns", "bgp", "ospf", "sflow"] as const) delete piece[l];
    out.push(piece);
  }
  return out;
}

/**
 * Pieces waiting for the rest, per receiving device. All pieces of a packet
 * arrive within one simulation run, so nothing here has to be saved with the lab.
 */
const waiting = new WeakMap<Device, Map<string, Frame[]>>();

/** The whole packet once `f` completes it, `f` itself if it is not a fragment, or null while pieces are missing. */
export function reassemble(device: Device, f: Frame): Frame | null {
  if (!isFragment(f)) return f;
  const ip = f.ipv4!;
  let queue = waiting.get(device);
  if (!queue) waiting.set(device, (queue = new Map()));
  const key = `${ip.srcIp}|${ip.dstIp}|${ip.protocolNumber ?? ip.protocol}|${ip.identification}`;
  const pieces = [...(queue.get(key) ?? []).filter((p) => (p.ipv4!.fragmentOffset ?? 0) !== (ip.fragmentOffset ?? 0)), f].sort(
    (a, b) => (a.ipv4!.fragmentOffset ?? 0) - (b.ipv4!.fragmentOffset ?? 0),
  );
  queue.set(key, pieces);
  const data: number[] = [];
  for (const p of pieces) {
    if ((p.ipv4!.fragmentOffset ?? 0) !== data.length) return null; // a hole
    data.push(...packetBytes(p).data);
  }
  if (pieces[pieces.length - 1].ipv4!.moreFragments) return null;
  queue.delete(key);
  const first = pieces[0];
  const whole = withHeader(first, packetBytes(first).header, data, { identification: ip.identification, offset: 0, more: false, df: false });
  whole.id = nextFrameId();
  whole.meta.packetId = first.meta.packetId?.split("/")[0];
  whole.meta.summary = first.meta.summary.replace(/ \(fragment 1, offset 0\)$/, "");
  return whole;
}
