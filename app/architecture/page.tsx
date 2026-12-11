import { redirect } from "next/navigation";

/** The single-switch simulator now lives in session workspaces under /lab. */
export default function ArchitecturePage() {
  redirect("/lab");
}
