/**
 * /report/{sessionId}: the diagnosis of a shared lab as a plain web page, the same text as
 * GET /api/diagnose/{sessionId}. Rendered on the server, so a browser tool or an AI that does
 * not run JavaScript reads the topology, configurations and state (the lab page itself needs it).
 * Same rule as the API: only labs their owner shared.
 */
import type { Metadata } from "next";
import React from "react";
import grammar from "../../../data/sonic-cli-grammar.json";
import { isGrammarLoaded, setGrammar } from "../../../lib/sonic/grammar";
import { diagnose } from "../../../lib/diagnose";
import { toMarkdown } from "../../../lib/diagnose/markdown";
import { loadLabSession, PrivateLab, SESSION_ID } from "../../../lib/diagnose/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Lab diagnosis - SONiC Network Lab", robots: { index: false, follow: false } };

async function reportText(id: string): Promise<{ text: string; ok: boolean }> {
  if (!SESSION_ID.test(id)) return { ok: false, text: `"${id}" is not a lab session ID. It looks like session_1794929513378_v3ypy.` };
  try {
    const lab = await loadLabSession(id);
    if (!lab?.network?.devices) return { ok: false, text: `There is no saved lab with the session ID ${id}. In the lab, press Diagnose, then "Make a link".` };
    if (!isGrammarLoaded()) setGrammar(grammar as unknown as Parameters<typeof setGrammar>[0]);
    return { ok: true, text: toMarkdown(diagnose(lab)) };
  } catch (e) {
    if (e instanceof PrivateLab) return { ok: false, text: `The lab ${id} is private. Its owner can make it readable: in the lab, press Diagnose, then "Make a link".` };
    return { ok: false, text: `The lab could not be read: ${(e as Error).message}. Try again, or POST the exported lab to /api/diagnose.` };
  }
}

export default async function ReportPage({ params }: { params: { sessionId: string } }) {
  const { text, ok } = await reportText(params.sessionId);
  return (
    <main className="mx-auto max-w-4xl p-4 text-[13px] leading-relaxed">
      <pre className="whitespace-pre-wrap break-words font-mono">{text}</pre>
      <p className="mt-6 border-t border-gray-500/40 pt-2 font-sans text-xs opacity-70">
        {ok ? "Diagnosis of the lab as last saved. " : ""}The same as JSON: /api/diagnose/{params.sessionId}?format=json
      </p>
    </main>
  );
}
