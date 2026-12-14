"use client";
export default function ErrorPage({ error, reset }: { error: Error; reset(): void }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas p-6 text-center font-sans text-fg">
      <h1 className="text-lg font-semibold">This page stopped working</h1>
      <p className="max-w-md text-sm text-muted">Your last saved lab is safe. Try again, or reload the page. If it happens again, report this message:</p>
      <code className="max-w-xl break-words rounded-md border border-edge bg-panel px-3 py-2 text-xs text-fg2">{error.message}</code>
      <button onClick={reset} className="btn-primary text-sm">
        Try again
      </button>
    </main>
  );
}
