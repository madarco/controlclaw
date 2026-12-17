import { notFound, redirect } from "next/navigation";
import { isSelfHosted } from "@/lib/runtime-env";
import { announceSetup, needsSetup } from "@/lib/self-hosted/setup-state.server";
import { emailTransport } from "@/lib/email";
import { SetupForm } from "./SetupForm";

/**
 * The first run of a self-hosted console (docs/features/self-hosted.md). Only there, and only while
 * the database has no user: afterwards it sends everyone to sign in. Not on the cloud at all.
 */
export default async function SetupPage() {
  if (!isSelfHosted()) notFound();
  if (!(await needsSetup())) redirect("/login");
  // A console whose start-up check failed (the database was not ready yet) prints one now.
  await announceSetup();
  return <SetupForm emailSetUp={emailTransport() === "smtp" || emailTransport() === "resend"} />;
}
