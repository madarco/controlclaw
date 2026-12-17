import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PAGE_HELP, pageHelpFor, pageStates, routeMatches, stepsForRole } from "./page-help-steps";
import { hasPermission } from "@/lib/permissions";
import { resumeTourStep, TOUR_STEPS } from "./tour-steps";

const words = (s: string) => s.trim().split(/\s+/).length;

/** Pages (route:state, or route:role) the owner chose to keep at two steps. */
const TWO_STEPS = new Set(["/dashboard/brain:plan", "/dashboard/brain:off", "/dashboard/team-chat:off", "/dashboard/agents:member"]);

test("every page's help has a few steps for each role and state, each with an anchor and a short body", () => {
  for (const page of PAGE_HELP) {
    const states = pageStates(page);
    for (const state of states.length ? states : [undefined]) {
      for (const role of ["owner", "admin", "member"] as const) {
        const steps = stepsForRole(page, role, state);
        const where = `${page.route}${state ? ` (${state})` : ""} for ${role}`;
        if (page.permission && !hasPermission(role, page.permission)) {
          assert.equal(steps.length, 0, `${where}: has help, but cannot open the page`);
          continue;
        }
        // The owner chose two steps for these; everything else gets three or four.
        const min = TWO_STEPS.has(`${page.route}:${state ?? ""}`) || TWO_STEPS.has(`${page.route}:${role}`) ? 2 : 3;
        assert.ok(steps.length >= min && steps.length <= 4, `${where}: ${steps.length} steps`);
      }
    }
    const ids = new Set<string>();
    for (const s of page.steps) {
      assert.ok(!ids.has(s.id), `${page.route}: duplicate step id ${s.id}`);
      ids.add(s.id);
      assert.match(s.anchor, /^[a-z][a-z0-9-]*$/, `${page.route}/${s.id}: anchor`);
      assert.ok(s.title.split(/\s+/).length <= 4, `${page.route}/${s.id}: title "${s.title}" is long`);
      assert.ok(words(s.body) <= 25, `${page.route}/${s.id}: ${words(s.body)} words`);
      assert.ok(s.body.split(/(?<=[.!?])\s+/).length <= 2, `${page.route}/${s.id}: more than two sentences`);
      assert.ok(!/—|\b(simply|easily|just)\b/i.test(s.body), `${page.route}/${s.id}: dash or filler word`);
      assert.ok(!(s.onlyWith && s.onlyWithout), `${page.route}/${s.id}: both onlyWith and onlyWithout`);
    }
  }
});

test("a page that reports no state gets none of the state-bound steps", () => {
  const brain = pageHelpFor("/dashboard/brain")!;
  assert.deepEqual(stepsForRole(brain, "owner"), []);
  for (const role of ["owner", "member"] as const) {
    assert.deepEqual(stepsForRole(brain, role, "off").map((s) => s.id), ["off-what", "off-privacy", "off-cost"]);
  }
  assert.deepEqual(stepsForRole(brain, "owner", "plan").map((s) => s.id), ["plan-what", "plan-upgrade"]);
  assert.deepEqual(stepsForRole(brain, "member", "plan").map((s) => s.id), ["plan-what", "plan-ask"]);
  const chat = pageHelpFor("/dashboard/team-chat")!;
  assert.deepEqual(stepsForRole(chat, "member", "off").map((s) => s.id), ["off-what", "off-privacy"]);
  assert.deepEqual(
    stepsForRole(chat, "member", "on").map((s) => s.id),
    ["on-open", "on-overview", "on-channels"],
  );
});

test("routes match exactly, with [id] standing for one segment", () => {
  assert.ok(routeMatches("/dashboard", "/dashboard"));
  assert.ok(routeMatches("/dashboard", "/dashboard/"));
  assert.ok(!routeMatches("/dashboard", "/dashboard/agents"));
  assert.ok(routeMatches("/dashboard/agents/[id]", "/dashboard/agents/abc"));
  assert.ok(!routeMatches("/dashboard/agents/[id]", "/dashboard/agents/abc/channels"));
  assert.equal(pageHelpFor("/dashboard/agents")?.route, "/dashboard/agents");
  assert.equal(pageHelpFor("/dashboard/agents/x1")?.route, "/dashboard/agents/[id]");
  assert.equal(pageHelpFor("/dashboard/agents/x1/logs"), null);
  assert.equal(pageHelpFor("/settings/billing"), null);
});

test("a member is never pointed at a control they cannot use", () => {
  const ids = (route: string, role: "owner" | "member") =>
    stepsForRole(pageHelpFor(route)!, role).map((s) => s.id);
  assert.ok(ids("/dashboard/agents", "owner").includes("bulk"));
  assert.ok(!ids("/dashboard/agents", "member").includes("bulk"));
  assert.ok(ids("/dashboard", "owner").includes("waiting"));
  assert.ok(!ids("/dashboard", "owner").includes("waiting-read"));
  assert.ok(ids("/dashboard", "member").includes("waiting-read"));
  assert.ok(!ids("/dashboard", "member").includes("waiting"));
  assert.ok(!ids("/dashboard/agents/[id]".replace("[id]", "a"), "member").includes("doctor"));
});

test("the first-run tour has unique ids and resumes at a clamped index", () => {
  assert.deepEqual(
    TOUR_STEPS.map((s) => s.id),
    ["agent", "firewall", "models", "channels", "wait"],
  );
  // The tour starts and ends on the Overview (owner, 2026-11-19).
  assert.ok(TOUR_STEPS.every((s) => s.route === "/dashboard"));
  assert.equal(TOUR_STEPS.at(-1)?.anchor, "page-help");
  assert.equal(TOUR_STEPS.find((s) => s.id === "channels")?.next.href, undefined);
  assert.equal(TOUR_STEPS.find((s) => s.id === "models")?.next.href, undefined);
  assert.equal(resumeTourStep(undefined), 0);
  assert.equal(resumeTourStep(2), 2);
  assert.equal(resumeTourStep(4), 4);
  assert.equal(resumeTourStep(9), TOUR_STEPS.length - 1);
  assert.equal(resumeTourStep(-1), 0);
  assert.equal(resumeTourStep(1.5), 0);
  assert.equal(resumeTourStep("3"), 0);
});

test("every anchor is put on an element somewhere in the app", () => {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const source: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name !== "demo" && !e.name.startsWith(".")) walk(join(dir, e.name));
      } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".test.ts")) {
        source.push(readFileSync(join(dir, e.name), "utf8"));
      }
    }
  };
  walk(root);
  // The console kit (AnchorTabs, StatCard) lives in the shared UI package.
  walk(fileURLToPath(new URL("../../../../../packages/console-ui/src", import.meta.url)));
  const all = source.join("\n");
  const anchors = [...PAGE_HELP.flatMap((p) => p.steps.map((s) => s.anchor)), ...TOUR_STEPS.map((s) => s.anchor)];
  for (const a of new Set(anchors)) {
    const found = a.startsWith("tab-")
      ? // AnchorTabs writes `tab-<id>` for each tab it is given.
        all.includes("data-tour={`tab-${t.id}`}") && all.includes(`id: "${a.slice(4)}"`)
      : new RegExp(`(data-tour=[^\\n]*"${a}"|tourId: "${a}"|tour="${a}")`).test(all);
    assert.ok(found, `no element carries data-tour="${a}"`);
  }
});
