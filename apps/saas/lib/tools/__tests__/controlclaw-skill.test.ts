import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { PERSON_ACTIONS } from "@/lib/tools/parity";
import { SECURITY_TABS } from "@/app/(security)/lib/security-rules-list";
import { AGENT_TAB_ANCHORS, FIREWALL_TAB_ANCHORS } from "@/app/(dashboard)/lib/console-tabs";
import { LINKS_MD, linksMd, offeredTools, SKILL_MD, skillMd } from "../../../scripts/gen-controlclaw-skill";

const APP = join(import.meta.dirname, "..", "..", "..", "app");

/** Every console page as a pattern: route groups dropped, `[id]` as one segment. */
function routes(dir = APP, out: RegExp[] = []): RegExp[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) routes(path, out);
    else if (entry.name === "page.tsx") {
      const url = "/" + relative(APP, dir).split(sep).filter((s) => !/^\(.*\)$/.test(s)).join("/");
      out.push(new RegExp(`^${url.replace(/\[[^\]]+\]/g, "[^/]+")}$`));
    }
  }
  return out;
}

const source = (file: string) => readFileSync(join(APP, file), "utf8");
/** An agent's page opens on its tab ids and its anchor map. */
function agentHashes(): Set<string> {
  const tabs = [...source("(agents)/components/AgentSettingsPanel.tsx").matchAll(/\{ id: "([a-z-]+)", label:/g)].map((m) => m[1]!);
  assert.ok(tabs.includes("home") && tabs.includes("model"), "the agent page's tabs were not found");
  return new Set([...tabs, ...Object.keys(AGENT_TAB_ANCHORS)]);
}
/** Other pages a link may jump into: the component that holds the section's id. Add a page here to link into it. */
const HASH_SOURCES: Record<string, string> = { "/settings/secrets": "(user)/components/LoginsSection.tsx" };

// The skill every box gets is generated in the cloud tree, with the cloud's tools. The open tree (no
// app/(payments), docs/plans/oss-fleet-seam.md) has fewer, so it would always differ there.
const openTree = !existsSync(join(APP, "(payments)"));
test("the skill's generated parts are current", { skip: openTree && "the open tree has fewer tools than the shipped skill" }, () => {
  const msg = "run: npx tsx -r ./scripts/server-only-shim.cjs scripts/gen-controlclaw-skill.ts, then pnpm --filter @controlclaw/skills gen";
  const current = readFileSync(SKILL_MD, "utf8");
  assert.equal(current, skillMd(current), msg);
  assert.equal(readFileSync(LINKS_MD, "utf8"), linksMd(), msg);
});

test("every action has an id of its own, one to five steps, and an ask the agent MCP offers", () => {
  const offered = new Set(offeredTools().map((t) => t.name));
  const ids = PERSON_ACTIONS.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, "ids repeat");
  for (const a of PERSON_ACTIONS) {
    assert.ok(a.steps.length >= 1 && a.steps.length <= 5, `${a.id}: ${a.steps.length} steps`);
    if (a.ask) assert.ok(offered.has(a.ask), `${a.id}: the agent MCP offers no ${a.ask}`);
  }
});

test("every path is a console page, and its hash and ?type= are ones the page opens on", () => {
  const pages = routes();
  const agent = agentHashes();
  const firewall = new Set(["overview", "settings", "codes", ...Object.keys(FIREWALL_TAB_ANCHORS)]);
  for (const a of PERSON_ACTIONS) {
    const url = new URL(a.path.replace("{agentId}", "agent-id"), "https://console.test");
    assert.ok(pages.some((p) => p.test(url.pathname)), `${a.id}: ${url.pathname} is not a console page`);
    const type = url.searchParams.get("type");
    if (type) assert.ok((SECURITY_TABS as readonly string[]).includes(type), `${a.id}: ?type=${type}`);
    const hash = url.hash.slice(1);
    if (a.tabShownWhenSetUp) assert.ok(url.pathname.startsWith("/dashboard/agents/") && hash, `${a.id}: tabShownWhenSetUp is for a tab of the agent's page`);
    if (!hash) continue;
    if (url.pathname.startsWith("/dashboard/agents/")) assert.ok(agent.has(hash), `${a.id}: an agent's page has no #${hash}`);
    else if (url.pathname === "/dashboard/firewall") assert.ok(firewall.has(hash), `${a.id}: the Firewall page has no #${hash}`);
    else if (url.pathname === "/dashboard/security") assert.equal(hash, "email-settings", `${a.id}: the Security page opens only #email-settings`);
    else {
      const file = HASH_SOURCES[url.pathname];
      assert.ok(file, `${a.id}: add ${url.pathname} to HASH_SOURCES with the component that holds #${hash}`);
      assert.ok(source(file).includes(`id="${hash}"`), `${a.id}: ${file} has no id="${hash}"`);
    }
  }
});

test("every tool SKILL.md names by hand is one the agent MCP offers", () => {
  const md = readFileSync(SKILL_MD, "utf8");
  const handWritten = md.slice(0, md.indexOf("<!-- tools:start -->")) + md.slice(md.indexOf("<!-- tools:end -->"));
  const offered = new Set([...offeredTools(), ...offeredTools("off")].map((t) => t.name));
  const named = [...handWritten.matchAll(/`([a-z][a-z_]+)`/g)].map((m) => m[1]).filter((n) => n.includes("_") && !/^(blocked|email_refused|email_recipient|permission_id|rules_loading|read_and_request|ok|action_blocked|app_needs_approval|too_many_calls|connection_required|queued_for_approval|result_stopped|execute_action|search_actions)/.test(n));
  assert.ok(named.length >= 3, named.join(", "));
  for (const name of named) assert.ok(offered.has(name), `SKILL.md names ${name}, which the agent MCP does not offer`);
});

test("the skill marks the reads an agent on read only does not have", () => {
  const md = readFileSync(SKILL_MD, "utf8");
  const read = new Set(offeredTools("read").map((t) => t.name));
  for (const t of offeredTools().filter((x) => x.readOnly)) {
    const line = md.split("\n").find((l) => l.startsWith(`- \`${t.name}\`:`));
    assert.ok(line, t.name);
    assert.equal(line.endsWith("(with read and ask only)"), !read.has(t.name), line);
  }
});
