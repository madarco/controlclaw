import "server-only";
import { isSelfHosted } from "@/lib/runtime-env";
import { assertCreatePrerequisites } from "@/app/(vm)/lib/create-preflight";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning-error";

/**
 * What a self-hosted console still needs before it can create a box, as the sentence that says so,
 * or null when nothing is missing (docs/features/self-hosted.md). The same check every create runs
 * first (`assertCreatePrerequisites`), asked ahead of time so the New agent dialog can show it
 * instead of failing on Create. Always null in the cloud, where those checks cannot refuse.
 */
export function consoleSetupMissing(): string | null {
  if (!isSelfHosted()) return null;
  try {
    assertCreatePrerequisites();
    return null;
  } catch (error) {
    if (error instanceof ProvisioningError) return error.message;
    throw error;
  }
}
