/** GET /api/diagnose/{sessionId}[?format=json] — why is this saved topology lab failing? (docs/DIAGNOSE_API.md) */
import { loadLabSession, PrivateLab, SESSION_ID } from "../../../../lib/diagnose/session";
import { fail, respond } from "../../../../lib/diagnose/respond";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: { sessionId: string } }) {
  if (!SESSION_ID.test(params.sessionId)) return fail(400, "Not a topology lab session ID. It looks like session_1794929513378_v3ypy.");
  let lab;
  try {
    lab = await loadLabSession(params.sessionId);
  } catch (e) {
    if (e instanceof PrivateLab) return fail(403, "This lab is private. Press Diagnose, then Share and make a link, in the lab, or POST the exported lab to /api/diagnose.");
    return fail(502, `Could not read the session: ${(e as Error).message}. You can POST the exported lab to /api/diagnose instead.`);
  }
  if (!lab?.network?.devices) return fail(404, "No saved lab with this session ID. Press Save in the lab first, or POST the exported lab to /api/diagnose.");
  return respond(lab, req);
}
