import Link from "next/link";

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-canvas p-6 text-center font-sans text-fg">
      <h1 className="text-lg font-semibold">There is no page here</h1>
      <div className="flex gap-2 text-sm">
        <Link href="/topology-lab" className="btn-primary">
          Network lab
        </Link>
        <Link href="/lab" className="btn">
          Hardware lab
        </Link>
      </div>
    </main>
  );
}
