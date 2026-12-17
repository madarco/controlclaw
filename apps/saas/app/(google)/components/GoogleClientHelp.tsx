"use client";

import { ExternalLink } from "lucide-react";
import { CopyButton } from "@/components/ui/copy-button";
import { Disclosure } from "@/app/(dashboard)/components/console-ui";
import { SetupGuide } from "@/app/(integrations)/components/SetupGuide";
import type { ConnectorClientSetup } from "@/app/(integrations)/lib/connectors.schema";
import { googleOauthSetup } from "../lib/google-oauth-guide";
import { GOOGLE_OAUTH_SKILL_COMMAND, googleOauthSkillPrompt, SKILLS_INSTALL_COMMAND, SKILLS_REPO_URL } from "../lib/google-oauth-skill";

/**
 * Step 1's two ways to get the OAuth client the form below asks for: an AI agent following the
 * public `controlclaw-google-oauth` skill (pasted with Copy prompt, or installed), or the steps by hand. Both are folded away; someone
 * who already has the JSON drops it and never opens either.
 */

const GUIDE: ConnectorClientSetup = { ...googleOauthSetup({ finish: "file" }), source: "controlclaw" };
const PROMPT = googleOauthSkillPrompt();

export function GoogleClientHelp({ redirectUri }: { redirectUri: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2" data-testid="google-client-help">
      <div className="text-[13px] text-ink-2">No client JSON yet? Create the OAuth client first, with an AI agent or by hand. It takes about 10 minutes.</div>

      <Disclosure title="Let an AI agent do it for you" data-testid="google-skill">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3 text-[12.5px] text-ink-2">
          <p>
            Let your Claude, ChatGPT, Cursor, etc. desktop app drive your <strong className="font-semibold text-ink">browser</strong> through the setup. It
            creates the project and turns on the APIs. It sets up the consent screen and the client, and saves the client JSON for you to drop below. You sign in
            to Google yourself, and it asks before it accepts Google’s terms or publishes the app.
          </p>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <CopyButton value={PROMPT} label="Copy prompt" toastMessage="Prompt copied. Paste it into your agent." data-testid="google-skill-copy-prompt" />
            <span>Paste it into your agent. The prompt has all the instructions.</span>
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-ink">Or install it as a skill</span>
              <CopyButton value={SKILLS_INSTALL_COMMAND} className="h-[26px] shrink-0 px-2 text-[12px]" data-testid="google-skill-install-copy" />
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg bg-bg-2 px-3 py-2 font-mono text-[11.5px] leading-relaxed text-ink" data-testid="google-skill-install">
              {SKILLS_INSTALL_COMMAND}
            </pre>
            <div>
              It asks which agents to add it to. Then run <code className="rounded bg-bg-2 px-1 font-mono text-[11.5px] text-ink">{GOOGLE_OAUTH_SKILL_COMMAND}</code>{" "}
              in Claude Code, or ask any other agent to set up the Google OAuth client for ControlClaw.
            </div>
          </div>

          <a href={SKILLS_REPO_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium underline" data-testid="google-skill-repo">
            The skill on GitHub <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </Disclosure>

      <Disclosure title="Do it yourself: step-by-step guide" data-testid="google-manual-guide">
        <SetupGuide guide={GUIDE} providerName="Google" redirectUri={redirectUri} title={null} flat />
      </Disclosure>
    </div>
  );
}
