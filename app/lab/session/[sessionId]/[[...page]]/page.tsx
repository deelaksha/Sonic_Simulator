"use client";
import { Suspense } from "react";
import { LabShell } from "@/components/lab/Shell";

export default function SessionPage({ params }: { params: { sessionId: string; page?: string[] } }) {
  return (
    <Suspense>
      <LabShell sessionId={params.sessionId} slug={params.page?.[0] ?? "overview"} />
    </Suspense>
  );
}
