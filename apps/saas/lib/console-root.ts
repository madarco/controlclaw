import { HAS_WEBSITE } from "@/lib/edition/site.website";
import { isSelfHosted } from "@/lib/runtime-env";

/**
 * Where `/` sends a person, or null when `/` is the website's home page.
 *
 * The cloud serves its marketing home at `/` (`app/(home)`). A console with no website has nothing
 * there: the open edition leaves `app/(home)` out (HAS_WEBSITE is false), and a self-hosted console
 * (`SELF_HOSTED=true`) is a console only, even when built from the private tree. There `/` goes to the
 * console for a signed-in person and to the sign-in page for anyone else. `/login` sends a console
 * with no account yet to `/setup`, and after sign-in to `/dashboard`.
 */
export function consoleRootRedirect(
  signedIn: boolean,
  hasWebsite: boolean = HAS_WEBSITE,
  selfHosted: boolean = isSelfHosted(),
): string | null {
  if (hasWebsite && !selfHosted) return null;
  return signedIn ? "/dashboard" : "/login";
}
