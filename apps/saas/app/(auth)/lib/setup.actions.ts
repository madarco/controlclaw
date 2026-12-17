"use server";

import { z } from "zod";
import { completeSetup, SetupError } from "@/lib/self-hosted/first-run.server";
import { prepareThisMachine } from "@/lib/self-hosted/first-agent.server";

const setupSchema = z.object({
  token: z.string().trim().min(1, "Enter the setup token from the console's log").max(200),
  name: z.string().trim().min(1, "Enter your name").max(120),
  email: z.string().trim().email("Enter a valid email address").max(254),
  password: z.string().min(8, "Use at least 8 characters").max(128),
  organizationName: z.string().trim().min(2, "Name your organization (at least 2 characters)").max(80),
});

/** `next`: where the page goes once the person is signed in (the first agent, or the console). */
export type SetupResult = { ok: true; next: string } | { ok: false; error: string };

/**
 * The first run of a self-hosted console (`/setup`, docs/features/self-hosted.md): the first account
 * and the organization. The page signs the person in with their password afterwards.
 */
export async function submitSetup(input: z.input<typeof setupSchema>): Promise<SetupResult> {
  const parsed = setupSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form and try again." };
  try {
    const made = await completeSetup(parsed.data);
    // This machine, ready for the first agent, when the console runs in its container. Never fails the setup.
    const next = await prepareThisMachine(made.organizationId, made.userId);
    return { ok: true, next };
  } catch (error) {
    if (error instanceof SetupError) return { ok: false, error: error.message };
    console.error("[setup] failed", error);
    return { ok: false, error: "Couldn’t finish the setup. Check the console's log and try again." };
  }
}
