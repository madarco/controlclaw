import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";
import { enabledSocialProviders } from "@/lib/social-providers";
import { SocialProvidersProvider } from "./components/SocialSignIn";
import { agentDomainSuffix } from "@/app/(agents)/lib/agent-domain";
import { AgentDomainProvider } from "@/app/(agents)/components/AgentDomainProvider";
import { SelfHostedProvider } from "@/lib/self-hosted-context";
import { isSelfHosted } from "@/lib/runtime-env";
import { emailGoesToLog } from "@/lib/email";
import { supportAddress } from "@/lib/support-address";

/** Sign-in, sign-up, invitations and verification: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

/**
 * Hands the sign-in pages the list of Google/GitHub providers that are switched on. Read from the
 * env vars here, on the server, so the client never needs a request to learn it.
 */
// Read on every request, not at build time: setting or removing a provider's env vars must change
// the buttons as soon as better-auth (which reads them at runtime) changes too.
export const dynamic = "force-dynamic";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  // The onboarding form shows the agent domain; read here, per request, for the same reason.
  // A self-hosted console closes sign-up and may have no email (docs/features/self-hosted.md).
  return (
    <SelfHostedProvider selfHosted={isSelfHosted()} linksInLog={emailGoesToLog()}>
      <SocialProvidersProvider providers={enabledSocialProviders()} support={supportAddress()}>
        <AgentDomainProvider suffix={agentDomainSuffix()}>{children}</AgentDomainProvider>
      </SocialProvidersProvider>
    </SelfHostedProvider>
  );
}
