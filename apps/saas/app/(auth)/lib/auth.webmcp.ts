import { RESET_PASSWORD_PAGE } from "@/lib/token-pages";
import { authClient } from "@/lib/auth.client";
import { defineTool } from "@/lib/webmcp/define-tool";
import { emptyInput } from "@/lib/webmcp/tool-helpers";
import { socialTargetsForCurrentPage, startSocialSignIn } from "./social-sign-in";
import { signInInput, signUpInput, magicLinkInput, socialSignInInput } from "./auth.schema";
import { humanCheckChallenge } from "./human-check.shared";
import { resetSupportChat } from "@/app/(support)/lib/chatwoot";

export function tools() {
  return [
    defineTool({
      name: "auth_sign_up",
      title: "Fill in the sign-up form",
      description:
        "Fill the name and email on the Create account form. The person types their password and presses Create account themselves: an agent cannot create the account. To ask for an account without a browser, use the signup_request tool on /api/mcp/signup instead.",
      input: signUpInput,
      annotations: { consequentialHint: false },
      run: async (input) => {
        const query = new URLSearchParams({ email: input.email, name: input.name });
        const next = `/onboarding?${query.toString()}`;
        // On the form already: the page reads the query (Next keeps useSearchParams in step with
        // history.replaceState). Elsewhere, open the form with the fields filled.
        if (window.location.pathname === "/onboarding") window.history.replaceState(null, "", next);
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        else window.location.assign(next);
        return {
          filled: true,
          next: "/onboarding",
          waitingFor: "the person to choose a password and press Create account",
        };
      },
    }),
    defineTool({
      name: "auth_sign_in",
      title: "Sign in",
      description:
        "Sign in with email and password. Accounts with two-factor authentication still require the human's second factor.",
      input: signInInput,
      annotations: { consequentialHint: true },
      run: async (input, { signal }) => {
        localStorage.setItem("returnUrl", "/dashboard");
        const response = await authClient.signIn.email(
          { ...input, callbackURL: "/dashboard" },
          { signal },
        );
        if (response.error) throw new Error("Could not sign in");
        if (
          (response.data as { twoFactorRedirect?: boolean } | null)
            ?.twoFactorRedirect
        )
          return { next: "/login/two-factor" };
        // Authentication succeeded; its session update may already have replaced these tools.
        // A fresh document reloads the session-bound server layouts after authentication.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/dashboard");
        return { ok: true, next: "/dashboard" };
      },
    }),
    defineTool({
      name: "auth_send_magic_link",
      title: "Send sign-in link",
      description:
        "Email a sign-in link. The human must open the email; the tool never returns the link.",
      input: magicLinkInput,
      annotations: { consequentialHint: true },
      run: async (input, { signal }) => {
        const response = await authClient.signIn.magicLink(
          { ...input, callbackURL: "/dashboard" },
          { signal },
        );
        if (humanCheckChallenge(response.error))
          return {
            sent: false,
            waitingFor:
              "the person: a link for a new address creates an account, and this browser has to confirm it is a person. Ask them to press Email me a sign-in link on the page.",
          };
        if (response.error) throw new Error("Could not send link");
        return { sent: true };
      },
    }),
    defineTool({
      name: "auth_request_password_reset",
      title: "Email a password reset link",
      description:
        "Email a link to set a new password. The answer is the same whether the address has an account or not, and the tool never returns the link: the person opens the email and types the new password themselves.",
      input: magicLinkInput,
      annotations: { consequentialHint: true },
      run: async (input, { signal }) => {
        const response = await authClient.requestPasswordReset({ email: input.email, redirectTo: RESET_PASSWORD_PAGE }, { signal });
        if (response.error) throw new Error("Could not send the reset email");
        return { sent: true, waitingFor: "the person to open the email and set a new password" };
      },
    }),
    defineTool({
      name: "auth_sign_in_with_provider",
      title: "Continue with Google or GitHub",
      description:
        "Open the Google or GitHub sign-in page. The human signs in there; a new account then goes to onboarding. Fails when that provider is not switched on.",
      input: socialSignInInput,
      annotations: { consequentialHint: true },
      run: async (input, { signal }) => {
        // The page's own returnUrl (an invitation, the MCP sign-in) wins, as it does for the buttons.
        const failed = await startSocialSignIn(input.provider, socialTargetsForCurrentPage(), signal);
        if (failed) throw new Error("Could not start that sign-in");
        return { next: input.provider === "google" ? "accounts.google.com" : "github.com" };
      },
    }),
    defineTool({
      name: "auth_sign_out",
      title: "Sign out",
      description: "End this browser session and open login.",
      input: emptyInput,
      annotations: { consequentialHint: true },
      run: async (_, { signal }) => {
        const response = await authClient.signOut({ fetchOptions: { signal } });
        if (response.error) throw new Error("Could not sign out");
        resetSupportChat();
        // Authentication succeeded; its session update may already have replaced these tools.
        // A fresh document reloads the session-bound server layouts after authentication.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.assign("/login");
        return { ok: true };
      },
    }),
  ];
}
