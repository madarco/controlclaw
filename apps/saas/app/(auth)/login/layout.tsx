import { Suspense } from "react";
import { redirect } from "next/navigation";
import { needsSetup } from "@/lib/self-hosted/setup-state.server";
import "../components/auth-shell.css";

export default async function LoginLayout({ children }: { children: React.ReactNode }) {
  // A self-hosted console with no account yet has nobody to sign in: its first run is `/setup`
  // (docs/features/self-hosted.md). Always false in the cloud.
  if (await needsSetup()) redirect("/setup");
  // An empty page in the sign-in colours while the search params resolve, not a "Loading…" line.
  return <Suspense fallback={<div className="ob-root" style={{ minHeight: "100vh" }} />}>{children}</Suspense>;
}
