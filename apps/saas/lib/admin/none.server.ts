import "server-only";
import type { AdminServer } from "./contract";

/**
 * A build without `app/(admin)` (docs/plans/oss-fleet-seam.md): no operator emails and no sign-up
 * funnel. Every call does nothing, as the cloud's do when they fail.
 */
export const admin: AdminServer = {
  async requestSignupNotice() {},
  async requestAgentCreatedNotice() {},
  async recordSignupStep() {
    return null;
  },
  async recordSignupSteps() {
    return null;
  },
  async recordAccountCreated() {},
  async attemptJourney() {
    return { id: "", fresh: false };
  },
  rememberRequestJourney() {},
  requestJourney() {
    return null;
  },
  withJourneyCookie(_request, response) {
    return response;
  },
};
