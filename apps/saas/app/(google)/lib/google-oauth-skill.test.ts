/**
 * Unit tests for the bundled Google OAuth skill prompt.
 * Run: npx tsx "app/(google)/lib/google-oauth-skill.test.ts"
 */
import assert from "node:assert/strict";
import { GOOGLE_OAUTH_SKILL_MD } from "./google-oauth-skill.generated";
import { googleOauthSkillPrompt, skillBody } from "./google-oauth-skill";
import { GOOGLE_ENABLE_APIS_URL, googleOauthSetup } from "./google-oauth-guide";
import { connectorGuide } from "@/app/(integrations)/lib/connector-guides";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.error(`  ❌ ${name}\n`, e);
  }
};

t("skillBody drops the front matter and keeps the rest", () => {
  assert.equal(skillBody("---\nname: x\ndescription: y\n---\n\n# Title\n\nBody\n"), "# Title\n\nBody");
  assert.equal(skillBody("---\r\nname: x\r\n---\r\n# Title\r\n"), "# Title");
});

t("skillBody leaves a file without front matter alone", () => {
  assert.equal(skillBody("# Title\n\n---\n\nafter a rule\n"), "# Title\n\n---\n\nafter a rule");
});

t("the bundled skill is the Google OAuth one, with front matter", () => {
  assert.match(GOOGLE_OAUTH_SKILL_MD, /^---\nname: controlclaw-google-oauth\n/);
});

t("the prompt starts with what it is for, then the skill without front matter", () => {
  const prompt = googleOauthSkillPrompt();
  const [first, blank, heading] = prompt.split("\n");
  assert.match(first, /Google OAuth client/);
  assert.match(first, /ControlClaw/);
  assert.equal(blank, "");
  assert.equal(heading, "# Google OAuth client for ControlClaw");
  assert.doesNotMatch(prompt, /^name: controlclaw-google-oauth$/m);
  assert.match(prompt, /https:\/\/controlclaw\.com\/oauth\/callback/);
});

t("the manual guide turns on all six APIs and ends the way each page takes the client", () => {
  const file = googleOauthSetup({ finish: "file" });
  const fields = googleOauthSetup({ finish: "fields", api: "Gmail API" });
  for (const id of ["gmail", "calendar-json", "drive", "people", "sheets", "docs"]) assert.ok(GOOGLE_ENABLE_APIS_URL.includes(`${id}.googleapis.com`), id);
  assert.ok(file.steps.some((s) => s.includes(GOOGLE_ENABLE_APIS_URL)));
  assert.ok(file.steps.some((s) => s.includes("Download JSON")));
  assert.ok(!fields.steps.some((s) => s.includes("Download JSON")));
  assert.ok(fields.steps.some((s) => s.includes("This app needs the Gmail API.")));
  assert.equal(file.docsLabel, "Google");
});

t("the Gmail, Calendar, Drive, Sheets and Docs dialogs show the same guide, written for Google", () => {
  for (const service of ["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs"]) {
    const guide = connectorGuide(service)?.oauth2;
    assert.equal(guide?.docsLabel, "Google", service);
    assert.equal(guide?.steps.length, googleOauthSetup({ finish: "fields" }).steps.length, service);
    assert.ok(guide?.scopesNote, service);
    assert.doesNotMatch(guide?.scopesNote ?? "", /has to pass/, `${service}: an unverified published app works`);
  }
});

if (fails) {
  console.error(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nall passed");
