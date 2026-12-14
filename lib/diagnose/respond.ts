/** Shared by the two /api/diagnose routes: run the checker and answer as JSON or Markdown. */
import grammar from "../../data/sonic-cli-grammar.json";
import { isGrammarLoaded, setGrammar } from "../sonic/grammar";
import { diagnose, LabInput } from "./index";
import { fixPrompt, toMarkdown } from "./markdown";

const HEADERS = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

export const fail = (status: number, error: string) => Response.json({ error }, { status, headers: HEADERS });

export function respond(lab: LabInput, req: Request): Response {
  if (!isGrammarLoaded()) setGrammar(grammar as unknown as Parameters<typeof setGrammar>[0]);
  const report = diagnose(lab);
  if (new URL(req.url).searchParams.get("format") === "json") return Response.json({ ...report, fixPrompt: fixPrompt(report) ?? null }, { headers: HEADERS });
  return new Response(toMarkdown(report), { headers: { ...HEADERS, "Content-Type": "text/markdown; charset=utf-8" } });
}
