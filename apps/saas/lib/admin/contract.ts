/**
 * The admin seam (docs/plans/oss-fleet-seam.md). The system admin panel, the operator emails about
 * new sign-ups and agents, and the sign-up funnel's records are cloud-only and live in `app/(admin)`.
 * Shared code reaches them through these objects; a build without `app/(admin)` gets `none.*`, where
 * each does nothing.
 */
import type { ComponentType } from "react";
import type { ConsoleNavItem } from "@/app/(dashboard)/components/console-nav";
import type { SignupStep } from "@/app/(auth)/lib/signup-funnel.shared";
import type { SignupView } from "@/app/(auth)/lib/signup-funnel.schema";

/** What the better-auth `user.create.after` hook is handed, as far as the seam reads it. */
export type SignupHookContext = { path?: string | null; headers?: Headers | null; request?: Request | null } | null | undefined;

export type SignupStepInput = {
  /** The journey id when the caller has it (the cookie, already read). */
  journeyId?: string | null;
  userId?: string | null;
  organizationId?: string | null;
  /** The request: its `cc_journey` cookie, its sign-up request header and its IP (hashed). */
  headers?: Headers | null;
  detail?: Record<string, unknown>;
  /** The emailed sign-up link (`signup_request.id`) the step is about: its journey is used. */
  signupRequestId?: string | null;
  /** Skip when this journey already has the same step with the same detail. */
  once?: boolean;
};

export type SignupStepEntry = { step: SignupStep; detail?: Record<string, unknown>; once?: boolean };

export type Journey = { id: string; fresh: boolean };

/** The server side. Every call is fire-and-forget: none throws. */
export interface AdminServer {
  /** Queues the operators' email about a new account. */
  requestSignupNotice(user: { id: string }, context: SignupHookContext): Promise<void>;
  /** Queues the operators' email about a new agent. */
  requestAgentCreatedNotice(input: { vmId: string; organizationId: string; actorUserId: string | null; size?: string | null; location?: string | null }): Promise<void>;

  /** The sign-up funnel (docs/features/signup-funnel.md): records one step. Resolves to the journey id, or null. */
  recordSignupStep(step: SignupStep, input?: SignupStepInput): Promise<string | null>;
  /** Records several steps on one journey. */
  recordSignupSteps(entries: SignupStepEntry[], input?: SignupStepInput): Promise<string | null>;
  /** From `user.create.after`: the account and its organization exist. */
  recordAccountCreated(user: { id: string; email?: string | null }, context: SignupHookContext): Promise<void>;
  /** The journey a sign-up attempt with no account yet belongs to. */
  attemptJourney(headers: Headers | null | undefined, signupRequestId?: string | null): Promise<Journey>;
  /** Keeps the sign-up check's journey for the hooks later in the same request. */
  rememberRequestJourney(request: Request | null | undefined, email: string, journey: Journey, headers: Headers | null | undefined): void;
  /** The journey the sign-up check used for this request or address, or null. */
  requestJourney(request: Request | null | undefined, email?: string | null, headers?: Headers | null): string | null;
  /** `response` with the journey cookie added when the sign-up check started a new journey. */
  withJourneyCookie(request: Request, response: Response): Response;
}

/** What client components use. */
export interface AdminUi {
  /** The admin panel's own sidebar, shown in place of the console's on /admin pages. */
  AdminSidebarNav: ComponentType<{ onNavigate?: () => void }>;
  /** The admin panel's pages, for the console header's menu. Empty with no admin panel. */
  ADMIN_NAV: ConsoleNavItem[];
  /** Reports a sign-up page view. Fire and forget. */
  reportSignupView(view: SignupView): void;
}
