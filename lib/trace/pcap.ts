/** Captured frames as a pcap file (libpcap savefile format 2.4, little-endian, Ethernet, microseconds). */
import { CaptureRecord } from "../engine";
import { frameToBytes } from "../sflow/wire";
import { hasWireBytes } from "./journey";

/** Frames the simulator keeps only as fields have no real bytes: they are left out and counted. */
export function toPcap(records: CaptureRecord[]): { bytes: Uint8Array; skipped: number } {
  const frames = records.filter((r) => hasWireBytes(r.frame)).map((r) => ({ ms: r.timeMs, data: frameToBytes(r.frame) }));
  const bytes = new Uint8Array(24 + frames.reduce((n, f) => n + 16 + f.data.length, 0));
  const v = new DataView(bytes.buffer);
  v.setUint32(0, 0xa1b2c3d4, true);
  v.setUint16(4, 2, true);
  v.setUint16(6, 4, true);
  v.setUint32(16, 262144, true); // snapshot length
  v.setUint32(20, 1, true); // LINKTYPE_ETHERNET
  let at = 24;
  for (const { ms, data } of frames) {
    v.setUint32(at, Math.floor(ms / 1000), true);
    v.setUint32(at + 4, Math.round((ms % 1000) * 1000), true);
    v.setUint32(at + 8, data.length, true);
    v.setUint32(at + 12, data.length, true);
    bytes.set(data, at + 16);
    at += 16 + data.length;
  }
  return { bytes, skipped: records.length - frames.length };
}
