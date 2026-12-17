import "server-only";
import type { AdminServer } from "./contract";
import { admin as impl } from "@/lib/edition/admin.server";

/** The admin seam's server side (`contract.ts`): operator emails and the sign-up funnel. */
export const admin: AdminServer = impl;

/** The sign-up funnel's one-step writer, which most callers need alone. Never throws. */
export const recordSignupStep: AdminServer["recordSignupStep"] = (step, input) => admin.recordSignupStep(step, input);

export type { SignupHookContext, SignupStepEntry, SignupStepInput } from "./contract";
