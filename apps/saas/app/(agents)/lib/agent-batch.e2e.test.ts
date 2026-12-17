/**
 * DB-backed test for creating several agents at once (docs/features/agent-templates.md): the list
 * and its problems, the worker's order, a row that fails, the one grant of the batch, Retry, and the
 * sweep for a batch whose worker went away. Hetzner is not called: `deps.create` stands in for
 * `runCreateAgent` and writes the rows a create would.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/agent-batch.e2e.test.ts"
 */
process.env.ENABLE_DISK_ENCRYPTION = "false";
import assert from "node:assert/strict";
import { and, desc, eq, inArray } from "drizzle-orm";
import { ORPCError, createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentBatch, agentBatchItem } from "@/lib/db/schema/agent-batch";
import { member, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { subscription } from "@/lib/db/schema/payments";
import { orgTemplate, templateApplyGrant } from "@/lib/db/schema/templates";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { TEMPLATE_IDS, systemTemplate } from "@/app/(templates)/lib/system-templates";
import { deleteOrgTemplate, saveOrgTemplate } from "@/app/(templates)/lib/org-templates.server";
import { deriveRow } from "@/app/(activity)/lib/derive";
import { isSettingTool } from "@/app/(templates)/lib/setting-tools.server";
import { CREATE_GRANT_MINUTES, settingSteps } from "@/app/(templates)/lib/template-run.server";
import { BATCH_GRANT_MAX_MINUTES, addAgentToBatchGrant } from "@/app/(templates)/lib/batch-grant.server";
import { BATCH_STALE_MS, cancelAgentBatch, finishStuckAgentBatches, getAgentBatch, listAgentBatches, previewAgentBatch, retryAgentBatch, runAgentBatch, startAgentBatch } from "./agent-batch.server";
import { router } from "@/lib/orpc.router";
import type { runCreateAgent } from "./create-agent.server";
import { batchStartInputSchema } from "./agent-batch";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const tag = cuid().slice(0, 6);
const OWNER = `test-bk-owner-${tag}`;
const ADMIN = `test-bk-admin-${tag}`;
const MEMBER = `test-bk-member-${tag}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const slug = (name: string) => `bk-${name}-${tag}`;

// A template with ControlClaw settings steps a grant can list.
const TEMPLATE = TEMPLATE_IDS.find((id) => settingSteps(systemTemplate(id)).some((s) => isSettingTool(s.setting.tool))) as (typeof TEMPLATE_IDS)[number];

const actor = (userId: string, memberRole: "owner" | "admin" | "member") => ({ userId, organizationId: ORG, memberRole });
const sent: string[] = [];
const send = async (batch: { id: string }) => {
  sent.push(batch.id);
};
const direct = <T>(_name: string, fn: () => Promise<T>) => fn();

/** What a create does to the database, without Hetzner. A slug in `failing` is refused in the create's own words. */
const failing = new Set<string>();
/** Slugs whose create throws after the agent exists, and slugs whose agent row has no machine behind it. */
const failsLate = new Set<string>();
const noMachine = new Set<string>();
/** Servers Hetzner has, by the agent row id on their label, and the ones the batch deleted. */
const labelled = new Map<string, number[]>();
const deletedServers: number[] = [];
const deps = {
  create: null as unknown as typeof runCreateAgent,
  serverExists: async (_id: number) => true,
  serversOf: async (vmId: string) => labelled.get(vmId) ?? [],
  deleteServer: async (id: number) => {
    deletedServers.push(id);
  },
};
const order: string[] = [];
/** The skills each create was given, by subdomain: the list pinned on the batch. */
const givenSkills = new Map<string, unknown>();
const skillGone = new Set<string>();
const fakeCreate: typeof runCreateAgent = async (who, input, options = {}) => {
  order.push(input.slug);
  givenSkills.set(input.slug, options.skills);
  // What the real create does when a pinned skill was deleted since: it tells the caller its name.
  if (skillGone.has(input.slug)) await options.onSkillsSkipped?.([{ kind: "skill", name: "batch-skill" }, { kind: "notes", name: "handbook" }, { kind: "notes", name: "glossary" }]);
  if (failing.has(input.slug)) throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Hetzner has no Standard machines left in Nuremberg right now. Nothing was created." });
  const id = options.vmId ?? cuid();
  await db.insert(vm).values({ id, organizationId: who.organizationId, name: input.slug, status: "initializing", role: "openclaw", hetznerServerId: noMachine.has(input.slug) ? null : 900000000 + (Date.now() % 1000000), ...box });
  await db.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: { template: input.template, displayName: input.name, templateApply: true, ...(input.note ? { note: input.note } : {}), ...(options.orgSnapshot ? { templateSnapshots: { [input.template]: options.orgSnapshot } } : {}) } });
  await options.confirmTemplate?.(id);
  if (failsLate.has(input.slug)) throw new Error("the event could not be written");
  return { id, name: input.slug, hostname: `${input.slug}.example.test`, displayName: input.name, status: "initializing", createdAt: new Date() };
};

deps.create = fakeCreate;
const itemsOf = (batchId: string) => db.select().from(agentBatchItem).where(eq(agentBatchItem.batchId, batchId)).orderBy(agentBatchItem.position);
const batchOf = async (batchId: string) => (await db.select().from(agentBatch).where(eq(agentBatch.id, batchId)))[0]!;
const grantOf = async (grantId: string) => (await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grantId)))[0]!;
const setPlan = (plan: string) => db.update(subscription).set({ plan }).where(eq(subscription.referenceId, ORG));

async function main() {
  assert.ok(TEMPLATE, "a template with settings steps exists");
  ORG = await createThrowawayOrg("bk");
  OTHER_ORG = await createThrowawayOrg("bk-other");
  await db.insert(user).values([
    { id: OWNER, name: "Batch Owner", email: `${OWNER}@example.com` },
    { id: ADMIN, name: "Batch Admin", email: `${ADMIN}@example.com` },
    { id: MEMBER, name: "Batch Member", email: `${MEMBER}@example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: ADMIN, role: "admin", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
  ]);
  // Team includes 5 agents; one exists, so four more fit.
  await db.insert(subscription).values({ id: cuid(), referenceId: ORG, plan: "team", status: "active", maxTokens: 0, maxCompute: 0 });
  await db.insert(vm).values([
    { id: cuid(), organizationId: ORG, name: slug("first"), status: "running", role: "openclaw", ...box },
    { id: cuid(), organizationId: OTHER_ORG, name: slug("theirs"), status: "running", role: "openclaw", ...box },
  ]);

  const rows = [
    { name: "Anna", slug: slug("anna"), note: "for Anna, sales" },
    { name: "Ben", slug: slug("ben") },
    { name: "Bad", slug: "Not A Subdomain" },
    { name: "Anna again", slug: slug("anna") },
    { name: "Theirs", slug: slug("theirs") },
    { name: "Cleo", slug: slug("cleo") },
    { name: "", slug: slug("noname") },
    { name: "Dan", slug: slug("dan") },
    { name: "Eve", slug: slug("eve") },
  ];
  let batchId = "";

  try {
    console.log("agent batch: the list");
    await check("each row's problem is named, and rows past the plan's limit are over it", async () => {
      const preview = await previewAgentBatch(ORG, rows);
      assert.deepEqual(
        preview.rows.map((r) => r.problem),
        [null, null, "subdomain", "duplicate", "taken", null, "name", null, "over_limit"],
      );
      assert.equal(preview.creatable, 4);
      assert.equal(preview.remaining, 4);
      assert.match(preview.rows[8]!.message!, /Over the 5 agents your Team plan includes/);
      assert.equal(preview.blocked, null);
      assert.equal(preview.running, null);
    });
    await check("a subdomain with spaces around it is checked as the one that is stored", async () => {
      const preview = await previewAgentBatch(ORG, [{ name: " Anna ", slug: ` ${slug("anna")} ` }, { name: "Again", slug: slug("anna") }, { name: "Theirs", slug: `${slug("theirs")} ` }]);
      assert.deepEqual(preview.rows.map((r) => r.problem), [null, "duplicate", "taken"]);
      assert.equal(preview.rows[0]!.slug, slug("anna"));
    });
    await check("a subdomain created five times this week is warned about, and still created", async () => {
      const ids = Array.from({ length: 5 }, () => cuid());
      await db.insert(event).values(ids.map((id) => ({ id, type: "vm.create", organizationId: OTHER_ORG, payload: { name: slug("ben") } })));
      const preview = await previewAgentBatch(ORG, rows);
      assert.equal(preview.rows[1]!.problem, null);
      assert.match(preview.rows[1]!.warning!, /used several times this week/);
      // The count is of every organization's creations: it is not shown.
      assert.doesNotMatch(JSON.stringify(preview), /\b5 times\b|\d+ agents were created/);
      assert.equal(preview.rows[0]!.warning, null);
      for (const id of ids) await db.delete(event).where(eq(event.id, id));
    });
    await check("an organization with no plan is told so for the whole list", async () => {
      const preview = await previewAgentBatch(OTHER_ORG, [{ name: "X", slug: slug("x") }]);
      assert.match(preview.blocked!, /No plan yet/);
    });

    console.log("agent batch: confirm");
    await check("a member cannot confirm a batch", async () => {
      await assert.rejects(startAgentBatch(actor(MEMBER, "member"), { rows, template: TEMPLATE }, { send }), /Only owners and admins/);
    });
    await check("Confirm writes every row, queued or skipped with its reason, and queues one event", async () => {
      ({ batchId } = await startAgentBatch(actor(OWNER, "owner"), { rows, template: TEMPLATE, timeZone: "Europe/Rome" }, { send }));
      const items = await itemsOf(batchId);
      assert.deepEqual(
        items.map((i) => i.state),
        ["queued", "queued", "skipped", "skipped", "skipped", "queued", "skipped", "queued", "skipped"],
      );
      assert.match(items[4]!.error!, /taken/);
      assert.deepEqual(sent, [batchId]);
      assert.equal((await batchOf(batchId)).status, "running");
    });
    await check("a second batch is refused while one is running", async () => {
      await assert.rejects(startAgentBatch(actor(ADMIN, "admin"), { rows: [{ name: "Z", slug: slug("z") }], template: TEMPLATE }, { send }), /still being created/);
      assert.equal((await previewAgentBatch(ORG, [])).running, batchId);
    });

    await check("two running batches for one organization cannot exist, whatever the check read", async () => {
      await assert.rejects(db.insert(agentBatch).values({ id: cuid(), organizationId: ORG, createdByUserId: OWNER, template: TEMPLATE }), /agent_batch_one_running_uq|Failed query/);
    });

    console.log("agent batch: the worker");
    await check("rows are created in order, one that fails does not stop the rest", async () => {
      failing.add(slug("cleo"));
      const result = await runAgentBatch(batchId, direct, deps);
      assert.deepEqual(result, { created: 3, failed: 1 });
      assert.deepEqual(order, [slug("anna"), slug("ben"), slug("cleo"), slug("dan")]);
      const items = await itemsOf(batchId);
      assert.deepEqual(
        items.filter((i) => i.state !== "skipped").map((i) => [i.state, !!i.vmId, i.attempts]),
        [["created", true, 1], ["created", true, 1], ["failed", false, 1], ["created", true, 1]],
      );
      assert.match(items[5]!.error!, /no Standard machines left/);
      const batch = await batchOf(batchId);
      assert.equal(batch.status, "done");
      assert.equal(batch.error, null);
    });
    await check("one grant names the three agents that were created, with the template's writes", async () => {
      const batch = await batchOf(batchId);
      const grant = await grantOf(batch.grantId!);
      const created = (await itemsOf(batchId)).filter((i) => i.state === "created").map((i) => i.vmId!);
      assert.deepEqual([...grant.vmIds].sort(), [...created].sort());
      assert.equal(grant.createdByUserId, OWNER);
      assert.equal(grant.templateName, TEMPLATE);
      assert.equal(grant.writes.length, settingSteps(systemTemplate(TEMPLATE)).filter((s) => isSettingTool(s.setting.tool)).length);
      assert.equal((await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).length, 1);
      for (const vmId of created) {
        const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, vmId));
        assert.equal(config!.metadata!.templateGrantId, grant.id);
        assert.equal(config!.metadata!.templateSettingsConfirmed!.length, grant.writes.length);
      }
      // The last agent added has its whole window.
      assert.ok(grant.expiresAt.getTime() > Date.now() + (CREATE_GRANT_MINUTES - 2) * 60_000);
    });
    await check("the result lists every row with its state, and the failed row can be retried", async () => {
      const view = await getAgentBatch(ORG, "owner", batchId);
      assert.deepEqual(view.counts, { created: 3, failed: 1, skipped: 5, waiting: 0 });
      assert.equal(view.canRetry, true);
      assert.equal(view.items[0]!.agent!.status, "initializing");
      assert.equal(view.items[0]!.agent!.template, "waiting");
      assert.equal(view.items[5]!.agent, null);
      assert.equal(view.items[0]!.agent!.settingsUnconfirmed, false);
      await assert.rejects(getAgentBatch(OTHER_ORG, "owner", batchId));
    });
    await check("a member cannot read a batch, list batches, check a list or cancel", async () => {
      await assert.rejects(getAgentBatch(ORG, "member", batchId), /Only owners and admins/);
      const asMember = createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId: MEMBER, organizationId: ORG, memberRole: "member", teamIds: [], scopes: [], clientId: "test" } } });
      await assert.rejects(asMember.agentBatch.get({ batchId }));
      await assert.rejects(asMember.agentBatch.list());
      await assert.rejects(asMember.agentBatch.preview({ rows: [] }));
      await assert.rejects(asMember.agentBatch.cancel({ batchId }));
      await assert.rejects(asMember.agentBatch.retry({ batchId }));
    });
    await check("the Agents page list has the batch with its counts", async () => {
      const [first] = await listAgentBatches(ORG);
      assert.equal(first!.id, batchId);
      assert.deepEqual(first!.counts, { created: 3, failed: 1, skipped: 5, waiting: 0 });
      assert.deepEqual(await listAgentBatches(OTHER_ORG), []);
    });

    console.log("agent batch: the grant");
    await check("an agent is added only by the worker, for the row that is creating it", async () => {
      const items = await itemsOf(batchId);
      const before = (await grantOf((await batchOf(batchId)).grantId!)).vmIds.length;
      // A row that is already created, the first agent of the organization, and another organization's agent.
      const [first] = await db.select().from(vm).where(eq(vm.name, slug("first")));
      const [theirs] = await db.select().from(vm).where(eq(vm.name, slug("theirs")));
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: items[0]!.id, vmId: items[0]!.vmId! }), "none");
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: items[5]!.id, vmId: first!.id }), "none");
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: items[5]!.id, vmId: theirs!.id }), "none");
      assert.equal((await grantOf((await batchOf(batchId)).grantId!)).vmIds.length, before);
    });
    await check("the grant's end moves with the last agent added; past its bound a new grant is made", async () => {
      const batch = await batchOf(batchId);
      const grant = await grantOf(batch.grantId!);
      const [item] = await db.insert(agentBatchItem).values({ id: cuid(), batchId, position: 20, name: "Late", slug: slug("late"), state: "creating" }).returning();
      const lateVm = cuid();
      await db.insert(vm).values({ id: lateVm, organizationId: ORG, name: slug("late"), status: "initializing", role: "openclaw", ...box });
      await db.insert(vmConfig).values({ id: cuid(), vmId: lateVm, metadata: { template: TEMPLATE, templateApply: true } });
      await db.update(agentBatch).set({ status: "running" }).where(eq(agentBatch.id, batchId));
      // Ninety minutes on: the end moves to two hours after that.
      const later = new Date(grant.createdAt.getTime() + 90 * 60_000);
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: item!.id, vmId: lateVm }, later), "added");
      const moved = await grantOf(grant.id);
      assert.ok(moved.vmIds.includes(lateVm));
      assert.ok(Math.abs(moved.expiresAt.getTime() - (later.getTime() + CREATE_GRANT_MINUTES * 60_000)) < 5_000);
      assert.deepEqual(moved.writes, grant.writes);
      // Later still, when the bound would leave less than a whole window: a new grant, not a short one.
      const veryLate = new Date(moved.expiresAt.getTime() - 60_000);
      await db.update(templateApplyGrant).set({ createdAt: new Date(veryLate.getTime() - (BATCH_GRANT_MAX_MINUTES - 10) * 60_000) }).where(eq(templateApplyGrant.id, grant.id));
      await db.update(templateApplyGrant).set({ vmIds: moved.vmIds.filter((id) => id !== lateVm) }).where(eq(templateApplyGrant.id, grant.id));
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: item!.id, vmId: lateVm }, veryLate), "issued");
      const fresh = await grantOf((await batchOf(batchId)).grantId!);
      assert.notEqual(fresh.id, grant.id);
      assert.ok(Math.abs(fresh.expiresAt.getTime() - (veryLate.getTime() + CREATE_GRANT_MINUTES * 60_000)) < 5_000);
      assert.ok(!(await grantOf(grant.id)).vmIds.includes(lateVm));
      // Put back as it was for the checks that follow.
      await db.delete(templateApplyGrant).where(eq(templateApplyGrant.id, fresh.id));
      await db.update(templateApplyGrant).set({ createdAt: grant.createdAt }).where(eq(templateApplyGrant.id, grant.id));
      await db.update(agentBatch).set({ grantId: grant.id }).where(eq(agentBatch.id, batchId));
      await db.delete(vm).where(eq(vm.id, lateVm));
      await db.delete(agentBatchItem).where(eq(agentBatchItem.id, item!.id));
      await db.update(agentBatch).set({ status: "done" }).where(eq(agentBatch.id, batchId));
    });
    await check("a grant whose writes are not the template's is not joined: a new one is made", async () => {
      const batch = await batchOf(batchId);
      const old = await grantOf(batch.grantId!);
      await db.update(templateApplyGrant).set({ writes: old.writes.slice(0, -1).concat({ stepId: "other", tool: "egress_create_rule", valuesHash: "x" }) }).where(eq(templateApplyGrant.id, old.id));
      const [item] = await db.insert(agentBatchItem).values({ id: cuid(), batchId, position: 21, name: "New", slug: slug("new"), state: "creating" }).returning();
      const newVm = cuid();
      await db.insert(vm).values({ id: newVm, organizationId: ORG, name: slug("new"), status: "initializing", role: "openclaw", ...box });
      await db.insert(vmConfig).values({ id: cuid(), vmId: newVm, metadata: { template: TEMPLATE, templateApply: true } });
      await db.update(agentBatch).set({ status: "running" }).where(eq(agentBatch.id, batchId));
      assert.equal(await addAgentToBatchGrant({ batchId, itemId: item!.id, vmId: newVm }), "issued");
      assert.ok(!(await grantOf(old.id)).vmIds.includes(newVm));
      const fresh = await grantOf((await batchOf(batchId)).grantId!);
      assert.notEqual(fresh.id, old.id);
      assert.deepEqual(fresh.vmIds, [newVm]);
      await db.delete(vm).where(eq(vm.id, newVm));
      await db.delete(agentBatchItem).where(eq(agentBatchItem.id, item!.id));
      await db.update(agentBatch).set({ status: "done" }).where(eq(agentBatch.id, batchId));
    });

    console.log("agent batch: retry");
    await check("a member cannot retry, an admin can, and the row is created as the admin", async () => {
      await assert.rejects(retryAgentBatch(actor(MEMBER, "member"), batchId, { send }), /Only owners and admins/);
      failing.clear();
      await retryAgentBatch(actor(ADMIN, "admin"), batchId, { send });
      assert.equal(sent.length, 2);
      assert.equal((await batchOf(batchId)).status, "running");
      assert.deepEqual(await runAgentBatch(batchId, direct, deps), { created: 1, failed: 0 });
      const items = await itemsOf(batchId);
      assert.deepEqual([items[5]!.state, items[5]!.attempts], ["created", 2]);
      // The admin confirmed this one, so it is not added to the owner's grant.
      const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, items[5]!.vmId!));
      const grant = await grantOf(config!.metadata!.templateGrantId!);
      assert.equal(grant.createdByUserId, ADMIN);
      assert.deepEqual(grant.vmIds, [items[5]!.vmId]);
      await assert.rejects(retryAgentBatch(actor(ADMIN, "admin"), batchId, { send }), /nothing to retry/);
    });

    console.log("agent batch: someone who lost the role, a queue that is down, a worker that went away");
    await setPlan("enterprise");
    await check("rows of someone who is no longer owner or admin are not created", async () => {
      const started = await startAgentBatch(actor(ADMIN, "admin"), { rows: [{ name: "Gus", slug: slug("gus") }], template: TEMPLATE }, { send });
      await db.update(member).set({ role: "member" }).where(and(eq(member.userId, ADMIN), eq(member.organizationId, ORG)));
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 1 });
      assert.match((await itemsOf(started.batchId))[0]!.error!, /can no longer create agents/);
      assert.ok(!order.includes(slug("gus")));
      await db.update(member).set({ role: "admin" }).where(and(eq(member.userId, ADMIN), eq(member.organizationId, ORG)));
    });
    await check("when the batch cannot be queued it is ended at once and says so", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Hal", slug: slug("hal") }], template: TEMPLATE }, {
        send: async () => {
          throw new Error("inngest is down");
        },
      });
      const batch = await batchOf(started.batchId);
      assert.equal(batch.status, "done");
      assert.match(batch.error!, /stopped before it finished/);
      const view = await getAgentBatch(ORG, "owner", started.batchId);
      assert.equal(view.items[0]!.state, "failed");
      assert.equal(view.canRetry, true);
    });
    await check("the sweep ends a batch whose worker went away, and leaves a live one alone", async () => {
      const names = ["ida", "jon", "kim", "lea", "max"];
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: names.map((n) => ({ name: n, slug: slug(n) })), template: TEMPLATE }, { send });
      const items = await itemsOf(started.batchId);
      // Ida's create got as far as a machine. Jon's left nothing. Kim's left an agent row with no
      // machine behind it. Lea's row names a machine Hetzner does not have. Max was never started.
      const idaVm = cuid(), kimVm = cuid(), leaVm = cuid();
      await db.insert(vm).values([
        { id: idaVm, organizationId: ORG, name: slug("ida"), status: "initializing", role: "openclaw", hetznerServerId: 777001, ...box },
        { id: kimVm, organizationId: ORG, name: slug("kim"), status: "creating", role: "openclaw", ...box },
        { id: leaVm, organizationId: ORG, name: slug("lea"), status: "creating", role: "openclaw", hetznerServerId: 777404, ...box },
      ]);
      await db.insert(vmConfig).values([
        { id: cuid(), vmId: idaVm, metadata: { template: TEMPLATE, templateApply: true } },
        { id: cuid(), vmId: kimVm, metadata: { template: TEMPLATE, templateApply: true } },
      ]);
      const ids = [idaVm, cuid(), kimVm, leaVm];
      for (const [n, i] of items.slice(0, 4).entries()) await db.update(agentBatchItem).set({ state: "creating", vmId: ids[n], startedAt: new Date() }).where(eq(agentBatchItem.id, i.id));
      const probed: number[] = [];
      const sweepDeps = { ...deps, serverExists: async (id: number) => (probed.push(id), id === 777001) };
      assert.equal(await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS - 60_000), { organizationId: ORG }, sweepDeps), 0);
      assert.equal((await batchOf(started.batchId)).status, "running");
      assert.equal(await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, sweepDeps), 1);
      const after = await itemsOf(started.batchId);
      assert.deepEqual(after.map((i) => i.state), ["created", "failed", "failed", "failed", "failed"]);
      assert.equal(after[0]!.vmId, idaVm);
      assert.match(after[1]!.error!, /while this agent was being created/);
      assert.match(after[4]!.error!, /before this agent was started/);
      // An agent row with no machine is not adopted, counted or billed: it is removed.
      assert.deepEqual(probed.sort(), [777001, 777404]);
      assert.equal((await db.select().from(vm).where(eq(vm.id, kimVm))).length, 0);
      assert.equal((await db.select().from(vm).where(eq(vm.id, leaVm))).length, 0);
      assert.equal(after[2]!.vmId, null);
      // The agent that was kept joined the batch's grant like the others.
      const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, idaVm));
      const grant = await grantOf(config!.metadata!.templateGrantId!);
      assert.ok(grant.vmIds.includes(idaVm));
      assert.equal((await batchOf(started.batchId)).grantId, grant.id);
      const batch = await batchOf(started.batchId);
      assert.equal(batch.status, "done");
      assert.match(batch.error!, /stopped before it finished/);
      // A worker that comes back late finds nothing to do.
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 0 });
    });
    await check("a machine that cannot be checked is neither adopted nor removed", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Ned", slug: slug("ned") }], template: TEMPLATE }, { send });
      const [item] = await itemsOf(started.batchId);
      const nedVm = cuid();
      await db.insert(vm).values({ id: nedVm, organizationId: ORG, name: slug("ned"), status: "creating", role: "openclaw", hetznerServerId: 777500, ...box });
      await db.update(agentBatchItem).set({ state: "creating", vmId: nedVm, startedAt: new Date() }).where(eq(agentBatchItem.id, item!.id));
      const down = { ...deps, serverExists: async () => { throw new Error("Hetzner is down"); } };
      await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, down);
      const [after] = await itemsOf(started.batchId);
      assert.equal(after!.state, "failed");
      assert.match(after!.error!, /couldn’t check its machine/);
      assert.equal(after!.vmId, nedVm);
      assert.equal((await db.select().from(vm).where(eq(vm.id, nedVm))).length, 1);
      // Retry looks again, by the id on the row. Still down: the row stays as it is and nothing is queued.
      const queuedBefore = sent.length;
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps: down });
      assert.equal((await itemsOf(started.batchId))[0]!.state, "failed");
      assert.equal((await batchOf(started.batchId)).status, "done");
      assert.equal(sent.length, queuedBefore);
      // Hetzner answers and has the machine: the agent is kept as the row's agent and joins the grant.
      await db.insert(vmConfig).values({ id: cuid(), vmId: nedVm, metadata: { template: TEMPLATE, templateApply: true } });
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps });
      const [kept] = await itemsOf(started.batchId);
      assert.deepEqual([kept!.state, kept!.vmId, kept!.error], ["created", nedVm, null]);
      assert.equal((await batchOf(started.batchId)).status, "done");
      const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, nedVm));
      assert.ok((await grantOf(config!.metadata!.templateGrantId!)).vmIds.includes(nedVm));
    });
    await check("an unchecked row whose machine is gone is cleared by Retry and created again", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Nia", slug: slug("nia") }], template: TEMPLATE }, { send });
      const [item] = await itemsOf(started.batchId);
      const niaVm = cuid();
      await db.insert(vm).values({ id: niaVm, organizationId: ORG, name: slug("nia"), status: "creating", role: "openclaw", hetznerServerId: 777600, ...box });
      await db.update(agentBatchItem).set({ state: "creating", vmId: niaVm, startedAt: new Date() }).where(eq(agentBatchItem.id, item!.id));
      await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, { ...deps, serverExists: async () => { throw new Error("Hetzner is down"); } });
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps: { ...deps, serverExists: async () => false } });
      assert.equal((await db.select().from(vm).where(eq(vm.id, niaVm))).length, 0);
      assert.deepEqual((await itemsOf(started.batchId)).map((i) => [i.state, i.vmId]), [["queued", null]]);
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 1, failed: 0 });
    });

    await check("a batch grant that was cancelled is not replaced: the next agent gets none and waits to be confirmed", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Fay", slug: slug("fay") }, { name: "Fin", slug: slug("fin") }], template: TEMPLATE }, { send });
      const revoking: typeof runCreateAgent = async (who, input, options) => {
        const made = await fakeCreate(who, input, options);
        // An owner cancels the confirmation after the first agent.
        if (input.slug === slug("fay")) await db.update(templateApplyGrant).set({ revokedAt: new Date() }).where(eq(templateApplyGrant.id, (await batchOf(started.batchId)).grantId!));
        return made;
      };
      const grantsBefore = (await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).length;
      assert.deepEqual(await runAgentBatch(started.batchId, direct, { ...deps, create: revoking }), { created: 2, failed: 0 });
      assert.equal((await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).length, grantsBefore + 1);
      const view = await getAgentBatch(ORG, "owner", started.batchId);
      assert.deepEqual(view.items.map((i) => i.agent!.settingsUnconfirmed), [false, true]);
      const [fin] = await db.select().from(vmConfig).innerJoin(vm, eq(vm.id, vmConfig.vmId)).where(eq(vm.name, slug("fin")));
      assert.equal(fin!.vm_config.metadata!.templateGrantId, undefined);
      await db.delete(vm).where(inArray(vm.name, [slug("fay"), slug("fin")]));
    });

    console.log("agent batch: a row's agent is found by its id, never by its name");
    await check("the server exists but its id was not written: the server is deleted with the row, nothing is orphaned", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Ola", slug: slug("ola") }], template: TEMPLATE }, { send });
      const [item] = await itemsOf(started.batchId);
      const olaVm = cuid();
      await db.insert(vm).values({ id: olaVm, organizationId: ORG, name: slug("ola"), status: "creating", role: "openclaw", ...box });
      await db.update(agentBatchItem).set({ state: "creating", vmId: olaVm, startedAt: new Date() }).where(eq(agentBatchItem.id, item!.id));
      labelled.set(olaVm, [888001]);
      // Hetzner cannot be asked: the row is not deleted while a server may be there.
      await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, { ...deps, serversOf: async () => { throw new Error("Hetzner is down"); } });
      assert.equal((await db.select().from(vm).where(eq(vm.id, olaVm))).length, 1);
      assert.match((await itemsOf(started.batchId))[0]!.error!, /couldn’t check its machine/);
      // The server cannot be deleted: still not deleted from the database.
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps: { ...deps, deleteServer: async () => { throw new Error("locked"); } } });
      assert.equal((await db.select().from(vm).where(eq(vm.id, olaVm))).length, 1);
      // Hetzner answers: the server ordered for this row is deleted first, then the row.
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps });
      assert.ok(deletedServers.includes(888001));
      assert.equal((await db.select().from(vm).where(eq(vm.id, olaVm))).length, 0);
      assert.deepEqual((await itemsOf(started.batchId)).map((i) => [i.state, i.vmId]), [["queued", null]]);
      labelled.clear();
      await cancelAgentBatch(actor(OWNER, "owner"), started.batchId);
    });
    await check("an agent of the same name made by hand is neither adopted nor deleted, by the sweep or by a failed create", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Pip", slug: slug("pip") }, { name: "Pru", slug: slug("pru") }], template: TEMPLATE }, { send });
      const [pip] = await itemsOf(started.batchId);
      // Someone creates agents with these names by hand after the list was checked. Pip's row was being created when the worker went away.
      const handPip = cuid(), handPru = cuid();
      await db.insert(vm).values([
        { id: handPip, organizationId: ORG, name: slug("pip"), status: "creating", role: "openclaw", createdAt: new Date(Date.now() + 1000), ...box },
        { id: handPru, organizationId: ORG, name: slug("pru"), status: "initializing", role: "openclaw", hetznerServerId: 888777, createdAt: new Date(Date.now() + 1000), ...box },
      ]);
      await db.insert(vmConfig).values([{ id: cuid(), vmId: handPip, metadata: { template: "blank", templateGrantId: "theirs" } }, { id: cuid(), vmId: handPru, metadata: { template: "blank", templateGrantId: "theirs" } }]);
      await db.update(agentBatchItem).set({ state: "creating", vmId: cuid(), startedAt: new Date() }).where(eq(agentBatchItem.id, pip!.id));
      await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, deps);
      const stopped = await itemsOf(started.batchId);
      assert.deepEqual(stopped.map((i) => [i.state, i.vmId]), [["failed", null], ["failed", null]]);
      // Pru's create fails as a unique violation does, wrapped as an internal error.
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send, deps });
      const clash: typeof runCreateAgent = async () => {
        throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "That subdomain is taken. Pick another one." });
      };
      assert.deepEqual(await runAgentBatch(started.batchId, direct, { ...deps, create: clash }), { created: 0, failed: 2 });
      assert.deepEqual((await itemsOf(started.batchId)).map((i) => [i.state, i.vmId]), [["failed", null], ["failed", null]]);
      for (const id of [handPip, handPru]) {
        const [row] = await db.select().from(vm).where(eq(vm.id, id));
        assert.ok(row, "the hand-made agent is still there");
        const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, id));
        assert.equal(config!.metadata!.templateGrantId, "theirs");
      }
      await db.delete(vm).where(inArray(vm.id, [handPip, handPru]));
    });

    console.log("agent batch: the sweep and a worker that comes back");
    await check("a worker that started a row since is left alone: the sweep ends nothing and the row's agent is not deleted", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Rio", slug: slug("rio") }], template: TEMPLATE }, { send });
      // The worker was away for a long time (an Inngest stall), then starts the row.
      await db.update(agentBatch).set({ heartbeatAt: new Date(Date.now() - BATCH_STALE_MS - 60_000) }).where(eq(agentBatch.id, started.batchId));
      noMachine.add(slug("rio"));
      let swept = -1;
      const racing: typeof runCreateAgent = async (who, input, options) => {
        const made = await fakeCreate(who, input, options);
        // The cron sweep runs while the create is under way: the agent's row is there with no server id yet.
        swept = await finishStuckAgentBatches(new Date(), { organizationId: ORG }, deps);
        assert.equal((await db.select().from(vm).where(eq(vm.id, made.id))).length, 1);
        return made;
      };
      assert.deepEqual(await runAgentBatch(started.batchId, direct, { ...deps, create: racing }), { created: 1, failed: 0 });
      noMachine.clear();
      assert.equal(swept, 0);
      const [item] = await itemsOf(started.batchId);
      assert.equal(item!.state, "created");
      assert.equal((await db.select().from(vm).where(eq(vm.id, item!.vmId!))).length, 1);
      assert.equal((await batchOf(started.batchId)).error, null);
    });
    await check("a batch the sweep took first: the worker that comes back creates nothing", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Sol", slug: slug("sol") }, { name: "Sue", slug: slug("sue") }], template: TEMPLATE }, { send });
      const [sol] = await itemsOf(started.batchId);
      const before = order.length;
      // The worker has been away; the sweep takes the batch.
      const lateDeps = { ...deps, create: fakeCreate };
      await db.update(agentBatch).set({ heartbeatAt: new Date(Date.now() - BATCH_STALE_MS - 60_000) }).where(eq(agentBatch.id, started.batchId));
      assert.equal(await finishStuckAgentBatches(new Date(), { organizationId: ORG }, deps), 1);
      // A second sweep, or one racing the first, takes nothing: the batch is no longer running.
      assert.equal(await finishStuckAgentBatches(new Date(Date.now() + BATCH_STALE_MS + 60_000), { organizationId: ORG }, deps), 0);
      // The resumed worker claimed its row a moment before the sweep read the rows: the row is
      // queued for it, and the batch is no longer running.
      await db.update(agentBatchItem).set({ state: "queued", error: null }).where(eq(agentBatchItem.id, sol!.id));
      const { createItemForTest } = await import("./agent-batch.server");
      assert.equal(await createItemForTest(started.batchId, sol!.id, lateDeps), "failed");
      assert.equal(order.length, before);
      const [after] = await itemsOf(started.batchId);
      assert.deepEqual([after!.state, after!.vmId], ["failed", null]);
      assert.match(after!.error!, /stopped before this agent was started/);
    });

    console.log("agent batch: a create that fails after its agent exists");
    await check("the row keeps the agent: it is not marked failed while the agent runs", async () => {
      failsLate.add(slug("oda"));
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Oda", slug: slug("oda") }], template: TEMPLATE }, { send });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 1, failed: 0 });
      const [item] = await itemsOf(started.batchId);
      assert.equal(item!.state, "created");
      const [agent] = await db.select().from(vm).where(eq(vm.name, slug("oda")));
      assert.equal(item!.vmId, agent!.id);
      assert.equal((await getAgentBatch(ORG, "owner", started.batchId)).canRetry, false);
    });
    await check("a create that fails with an agent row and no machine leaves a failed row and no agent", async () => {
      failsLate.add(slug("pia"));
      noMachine.add(slug("pia"));
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Pia", slug: slug("pia") }], template: TEMPLATE }, { send });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 1 });
      const [item] = await itemsOf(started.batchId);
      assert.equal(item!.state, "failed");
      assert.equal(item!.error, "This agent couldn’t be created.");
      assert.equal((await db.select().from(vm).where(eq(vm.name, slug("pia")))).length, 0);
      // The subdomain is free, so Retry can create it.
      failsLate.clear();
      noMachine.clear();
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 1, failed: 0 });
    });

    console.log("agent batch: a confirmer who is banned or deleted");
    await check("a banned confirmer stops the batch: the row and the rows left fail with the reason", async () => {
      const started = await startAgentBatch(actor(ADMIN, "admin"), { rows: [{ name: "Quin", slug: slug("quin") }, { name: "Rae", slug: slug("rae") }], template: TEMPLATE }, { send });
      await db.update(user).set({ banned: true }).where(eq(user.id, ADMIN));
      const before = order.length;
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 1 });
      assert.equal(order.length, before);
      const after = await itemsOf(started.batchId);
      assert.deepEqual(after.map((i) => i.state), ["failed", "failed"]);
      assert.match(after[1]!.error!, /can no longer create agents/);
      assert.equal((await batchOf(started.batchId)).status, "done");
      await db.update(user).set({ banned: false }).where(eq(user.id, ADMIN));
    });
    await check("deleting the confirmer keeps the batch and stops it", async () => {
      const GONE = `test-bk-gone-${tag}`;
      await db.insert(user).values({ id: GONE, name: "Gone", email: `${GONE}@example.com` });
      await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: GONE, role: "admin", createdAt: new Date() });
      const started = await startAgentBatch(actor(GONE, "admin"), { rows: [{ name: "Sam", slug: slug("sam") }, { name: "Tia", slug: slug("tia") }], template: TEMPLATE }, { send });
      await db.delete(user).where(eq(user.id, GONE));
      const batch = await batchOf(started.batchId);
      assert.equal(batch.createdByUserId, null);
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 1 });
      assert.deepEqual((await itemsOf(started.batchId)).map((i) => i.state), ["failed", "failed"]);
      // Another owner or admin retries it, as themselves.
      await retryAgentBatch(actor(OWNER, "owner"), started.batchId, { send });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 2, failed: 0 });
    });

    console.log("agent batch: cancel");
    await check("Cancel skips the rows not started; the row in flight finishes and the batch ends after it", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: ["uma", "val", "wes"].map((n) => ({ name: n, slug: slug(n) })), template: TEMPLATE }, { send });
      // Cancelled from inside the first row's create: that is "while a row is being created".
      const cancelling: typeof runCreateAgent = async (who, input, options) => {
        const made = await fakeCreate(who, input, options);
        await assert.rejects(cancelAgentBatch(actor(MEMBER, "member"), started.batchId), /Only owners and admins/);
        await cancelAgentBatch(actor(ADMIN, "admin"), started.batchId);
        assert.equal((await batchOf(started.batchId)).status, "running");
        return made;
      };
      assert.deepEqual(await runAgentBatch(started.batchId, direct, { ...deps, create: cancelling }), { created: 1, failed: 0 });
      const after = await itemsOf(started.batchId);
      assert.deepEqual(after.map((i) => i.state), ["created", "skipped", "skipped"]);
      assert.match(after[1]!.error!, /Cancelled before this agent was started/);
      const view = await getAgentBatch(ORG, "owner", started.batchId);
      assert.equal(view.status, "done");
      assert.equal(view.cancelled, true);
      assert.equal(view.canRetry, false);
      await assert.rejects(cancelAgentBatch(actor(OWNER, "owner"), started.batchId), /isn’t running/);
    });
    await check("Cancel with no row in flight ends the batch at once", async () => {
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Xan", slug: slug("xan") }], template: TEMPLATE }, { send });
      await cancelAgentBatch(actor(OWNER, "owner"), started.batchId);
      assert.equal((await batchOf(started.batchId)).status, "done");
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 0 });
      assert.equal((await listAgentBatches(ORG))[0]!.cancelled, true);
    });
    await check("the row's certificate warning is kept on the batch", async () => {
      const ids = Array.from({ length: 5 }, () => cuid());
      await db.insert(event).values(ids.map((id) => ({ id, type: "vm.create", organizationId: OTHER_ORG, payload: { name: slug("yan") } })));
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Yan", slug: slug("yan") }], template: TEMPLATE }, { send });
      assert.match((await getAgentBatch(ORG, "owner", started.batchId)).items[0]!.warning!, /used several times this week/);
      await cancelAgentBatch(actor(OWNER, "owner"), started.batchId);
      for (const id of ids) await db.delete(event).where(eq(event.id, id));
    });

    // One of the organization's own templates (docs/features/agent-templates.md).
    const ORG_YAML = (domain: string) => `name: sales
description: For the sales team.
steps:
  - id: soul
    title: Write the instructions
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
  - id: crm-access
    title: Allow ${domain}
    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: ${domain}, effect: allow } }
`;
    const orgFiles = (domain: string) => [
      { path: "template.yaml", content: ORG_YAML(domain), executable: false },
      { path: "files/SOUL.md", content: "You help the sales team.\n", executable: false },
    ];
    let orgSaved = 0;
    const saveOrg = async (organizationId: string, domain = "crm.example.com") => {
      const saved = await saveOrgTemplate({ userId: OWNER, organizationId, memberRole: "owner" }, { name: domain === "crm.example.com" && !orgSaved++ ? "Sales agent" : `Sales agent ${cuid().slice(0, 6)}`, files: orgFiles(domain) });
      assert.ok(saved.ok, saved.ok ? "" : saved.problems.join("; "));
      return saved.id;
    };
    const hashOf = async (id: string) => (await db.select({ hash: orgTemplate.hash }).from(orgTemplate).where(eq(orgTemplate.id, id)))[0]!.hash;
    console.log("agent batch: one of the organization's templates");
    await check("a batch from one of the organization's templates: each agent keeps the confirmed version, one grant lists its settings step", async () => {
      const templateId = await saveOrg(ORG);
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Oa", slug: slug("oa") }, { name: "Ob", slug: slug("ob") }], template: templateId, templateHash: await hashOf(templateId) }, { send });
      const batch = await batchOf(started.batchId);
      assert.equal(batch.templateSnapshot!.name, "Sales agent");
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 2, failed: 0 });
      const items = await itemsOf(started.batchId);
      for (const item of items) {
        const [config] = await db.select().from(vmConfig).where(eq(vmConfig.vmId, item.vmId!));
        assert.equal(config!.metadata!.templateSnapshots![templateId]!.hash, batch.templateSnapshot!.hash);
        assert.deepEqual(config!.metadata!.templateSettingsConfirmed, ["crm-access"]);
      }
      const grant = await grantOf((await batchOf(started.batchId)).grantId!);
      assert.deepEqual([...grant.vmIds].sort(), items.map((i) => i.vmId!).sort());
      assert.deepEqual(grant.writes.map((w) => [w.stepId, w.tool]), [["crm-access", "egress_create_rule"]]);
      const view = await getAgentBatch(ORG, "owner", started.batchId);
      assert.equal(view.template.name, "Sales agent");
      assert.equal(view.items.every((i) => i.agent && !i.agent.settingsUnconfirmed), true);
      assert.equal((await listAgentBatches(ORG))[0]!.template, "Sales agent");
      const [confirmed] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "agent_batch.confirmed"))).orderBy(desc(event.createdAt)).limit(1);
      assert.match(deriveRow({ id: confirmed!.id, type: confirmed!.type, payload: confirmed!.payload, createdAt: confirmed!.createdAt, vmName: null }).message, /2 agents from the template Sales agent/);
    });
    await check("a template changed after Confirm: the rows left are not created, and Retry does not create them either", async () => {
      const templateId = await saveOrg(ORG);
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Pa", slug: slug("pa") }, { name: "Pb", slug: slug("pb") }], template: templateId, templateHash: await hashOf(templateId) }, { send });
      await deleteOrgTemplate(actor(OWNER, "owner"), templateId);
      const before = order.length;
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 2 });
      assert.equal(order.length, before);
      const items = await itemsOf(started.batchId);
      assert.match(items[0]!.error!, /changed or deleted after this batch was confirmed/);
      assert.equal(items.every((i) => i.state === "failed" && !i.vmId), true);
      await retryAgentBatch(actor(ADMIN, "admin"), started.batchId, { send });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 0, failed: 2 });
    });
    await check("a template of another organization, a deleted one, or another version than the dialog showed is refused at Confirm", async () => {
      const theirs = await saveOrg(OTHER_ORG);
      const row = [{ name: "Qa", slug: slug("qa") }];
      await assert.rejects(startAgentBatch(actor(OWNER, "owner"), { rows: row, template: theirs }, { send }), /isn’t available/);
      await assert.rejects(startAgentBatch(actor(OWNER, "owner"), { rows: row, template: "org-doesnotexist" }, { send }), /isn’t available/);
      const mine = await saveOrg(ORG, "other.example.com");
      await assert.rejects(startAgentBatch(actor(OWNER, "owner"), { rows: row, template: mine, templateHash: "0".repeat(64) }, { send }), /changed the template while this list was open/);
      // The version shown is required for one of the organization's own, by the schema and by the handler.
      await assert.rejects(startAgentBatch(actor(OWNER, "owner"), { rows: row, template: mine }, { send }), /changed the template while this list was open/);
      assert.equal(batchStartInputSchema.safeParse({ rows: row, template: mine }).success, false);
      assert.equal(batchStartInputSchema.safeParse({ rows: row, template: mine, templateHash: await hashOf(mine) }).success, true);
      assert.equal(batchStartInputSchema.safeParse({ rows: row, template: TEMPLATE }).success, true);
      await assert.rejects(startAgentBatch(actor(MEMBER, "member"), { rows: row, template: mine, templateHash: await hashOf(mine) }, { send }), (e: { code?: string }) => e.code === "FORBIDDEN");
      assert.equal((await db.select().from(agentBatch).where(and(eq(agentBatch.organizationId, ORG), eq(agentBatch.status, "running")))).length, 0);
    });
    await check("the skills for new agents are pinned at Confirm, and each row is created with that list", async () => {
      const { saveOrgSkill } = await import("@/app/(skills)/lib/org-skills.server");
      const { setSkillDefault } = await import("@/app/(skills)/lib/skill-installs.server");
      const text = (body: string) => [{ path: "SKILL.md", executable: false, encoding: "utf8" as const, content: `---\nname: batch-skill\ndescription: x\n---\n\n${body}\n` }];
      const saved = await saveOrgSkill(actor(OWNER, "owner"), { files: text("v1") });
      assert.ok(saved.ok);
      await setSkillDefault(actor(OWNER, "owner"), { id: saved.id, on: true });
      const { startSkillsView } = await import("@/app/(skills)/lib/skill-installs.server");
      const shown = (await startSkillsView(ORG)).map((s) => s.versionId);
      const row = [{ name: "Sk", slug: slug("sk") }];
      // Confirm is for the list the dialog showed: another list is refused and no batch is made.
      await assert.rejects(startAgentBatch(actor(OWNER, "owner"), { rows: row, template: TEMPLATE, startSkills: [] }, { send }), (e: { code?: string }) => e.code === "PRECONDITION_FAILED");
      assert.equal((await db.select().from(agentBatch).where(and(eq(agentBatch.organizationId, ORG), eq(agentBatch.status, "running")))).length, 0);
      skillGone.add(slug("sk"));
      const started = await startAgentBatch(actor(OWNER, "owner"), { rows: row, template: TEMPLATE, startSkills: shown }, { send });
      const pinned = (await batchOf(started.batchId)).skills;
      assert.deepEqual(pinned?.map((s) => [s.name, s.source, s.skillId]), [["batch-skill", "organization", saved.id]]);
      // A new version, and the skill off the list, after Confirm: the batch keeps what it pinned.
      assert.ok((await saveOrgSkill(actor(OWNER, "owner"), { id: saved.id, files: text("v2") })).ok);
      await setSkillDefault(actor(OWNER, "owner"), { id: saved.id, on: false });
      assert.deepEqual(await runAgentBatch(started.batchId, direct, deps), { created: 1, failed: 0 });
      assert.deepEqual(givenSkills.get(slug("sk")), pinned);
      // A skill deleted since Confirm is said on the row, and the row is still created.
      const [item] = await itemsOf(started.batchId);
      // Each is named as what it is: a skill is not "notes", and a set of notes is not a "skill".
      assert.deepEqual([item!.state, item!.warning], ["created", "Not installed, because it was deleted from your organization's skills since: batch-skill. Not given to the agent, because they were deleted from your organization's shared notes since: handbook, glossary."]);
      const { skippedNote } = await import("./agent-batch.server");
      assert.equal(skippedNote([{ kind: "notes", name: "handbook" }]), "Not given to the agent, because it was deleted from your organization's shared notes since: handbook.");
      // A batch whose dialog showed no list starts its agents with none.
      await setSkillDefault(actor(OWNER, "owner"), { id: saved.id, on: true });
      const none = await startAgentBatch(actor(OWNER, "owner"), { rows: [{ name: "Sn", slug: slug("sn") }], template: TEMPLATE }, { send });
      assert.deepEqual((await batchOf(none.batchId)).skills, []);
      assert.deepEqual(await runAgentBatch(none.batchId, direct, deps), { created: 1, failed: 0 });
      assert.deepEqual(givenSkills.get(slug("sn")), []);
    });
  } finally {
    await db.delete(event).where(eq(event.organizationId, ORG));
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, ADMIN));
    await db.delete(user).where(eq(user.id, MEMBER));
  }
  console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
  process.exit(fails ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
