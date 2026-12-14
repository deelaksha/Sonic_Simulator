/** POST /api/diagnose[?format=json] — diagnose a lab sent in the request body (docs/DIAGNOSE_API.md). */
import type { Connection } from "../../../lib/models/topology";
import type { Device } from "../../../lib/models/device";
import { fail, respond } from "../../../lib/diagnose/respond";

export const dynamic = "force-dynamic";

const MAX_BYTES = 4_000_000; // Vercel stops request bodies at 4.5 MB

export async function POST(req: Request) {
  const text = await req.text();
  if (text.length > MAX_BYTES) return fail(413, "The lab is larger than 4 MB.");
  try {
    const body = JSON.parse(text);
    // Either a saved session ({ network }) or the lab's Export file ({ devices: [], connections: [] }).
    const network = body.network ?? { devices: Object.fromEntries((body.devices as Device[]).map((d) => [d.id, d])), connections: (body.connections ?? []) as Connection[] };
    if (!network.devices || !Array.isArray(network.connections)) throw new Error("no devices / connections");
    return respond({ id: body.id, name: body.name, updatedAt: body.updatedAt, terminals: body.terminals, network }, req);
  } catch (e) {
    return fail(400, `Not a lab export: ${(e as Error).message}`);
  }
}
