import { GOOGLE_OAUTH_SKILL_MD } from "./google-oauth-skill.generated";

/**
 * The public `controlclaw-google-oauth` skill, which lets a coding agent create the OAuth client
 * that step 1 of the Google page asks for. SKILL.md is bundled at build time by
 * `scripts/gen-google-oauth-skill.ts`, so the Copy prompt button never reaches GitHub.
 */

export const SKILLS_REPO_URL = "https://github.com/madarco/controlclaw-skills";
export const GOOGLE_OAUTH_SKILL_URL = `${SKILLS_REPO_URL}/blob/main/skills/controlclaw-google-oauth/SKILL.md`;
export const GOOGLE_OAUTH_SKILL_COMMAND = "/controlclaw-google-oauth";

/** Installs just this skill with the skills.sh CLI (`npx skills`), which asks which agents to add it to. */
export const SKILLS_INSTALL_COMMAND = "npx skills add madarco/controlclaw-skills --skill controlclaw-google-oauth";

/** A skill file without its YAML front matter: the part an agent reads as instructions. */
export function skillBody(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
  return (match ? markdown.slice(match[0].length) : markdown).trim();
}

/** What Copy prompt puts on the clipboard: one line saying what it is for, then the skill. */
export function googleOauthSkillPrompt(markdown: string = GOOGLE_OAUTH_SKILL_MD): string {
  return [
    `Help me create a Google OAuth client to connect my Google account to ControlClaw. Follow these instructions (the controlclaw-google-oauth skill from ${SKILLS_REPO_URL}):`,
    "",
    skillBody(markdown),
    "",
  ].join("\n");
}
