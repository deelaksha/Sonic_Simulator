import type { Metadata } from "next";

export const metadata: Metadata = { title: "SONiC Network Lab" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
