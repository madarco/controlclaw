/**
 * DB-backed test for repairing a failed template step with Doctor (docs/features/agent-templates.md,
 * "Repairing a failed step"): what the console sends the firewall, what it takes from the agent's
 * report afterwards, and the proposal route, which reads a pack as text from a stranger. The
 * firewall and the agent are stood in for; their own tests are in rust/bins/mitm-agent
 * (doctor-repair.test.ts) and packages/templates (repair.test.ts).
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/template-repair.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { bundleHash, type BundleFile } from "@controlclaw/templates/bundle";
import systemFiles from "@/lib/templates/system-files.generated.json";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { doctorSession } from "@/lib/db/schema/doctor";
import { event } from "@/lib/db/schema/events";
import { llmCredential } from "@/lib/db/schema/llm";
import { orgTemplate, templateProposal } from "@/lib/db/schema/templates";
import { firewallCommand, vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { runDoctorGet, runDoctorStart } from "@/app/(doctor)/lib/doctor.server";
import { POST } from "../api/vm-agent/template-proposal/route";
import { saveOrgTemplate } from "./org-templates.server";
import { agentTemplateView, recordTemplateReport } from "./template-run.server";
import { templateReportBodySchema } from "./template-run.schema";
import { PROPOSAL_BODY_BYTES, PROPOSAL_LIMIT, diffLines } from "./template-proposal.schema";
import { deleteTemplateProposal, getTemplateProposal, listTemplateProposals, proposalDraft, sweepTemplateProposals } from "./template-proposal.server";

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

const FW = cuid(), AGENT = cuid(), FOREIGN_FW = cuid(), FOREIGN_AGENT = cuid(), CRED = cuid();
const OWNER = `test-tplrepair-owner-${cuid().slice(0, 8)}`, STRANGER = `test-tplrepair-stranger-${cuid().slice(0, 8)}`;
let ORG = "", OTHER_ORG = "";
const fwKeys = generateEd25519Keypair(), foreignKeys = generateEd25519Keypair(), agentKeys = generateEd25519Keypair();
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const FEATURES = ["templates", "templates_apply", "templates_code", "templates_repair", "doctor_v1"];
const TEMPLATE = "software-factory";
const BASE = (systemFiles as Record<string, BundleFile[]>)[TEMPLATE]!;
const BASE_HASH = bundleHash(BASE);
const GH = BASE.find((f) => f.path === "scripts/gh-apply.sh")!;
const REPAIRED = `${GH.content}\n# pinned: the newest release has no build for this machine\n`;
const ran = (over: Record<string, string> = {}) => ["soul", "agents", "local-bin", "gh", "uv", "build-tools"].map((id) => ({ id, kind: "run", status: over[id] ?? "ok", message: over[id] === "failed" ? "could not be applied" : "holds" }));
const APPLIED = (steps = ran({ "build-tools": "failed" })): VmConfigMetadata => ({ template: TEMPLATE, templateApply: true, displayName: "Atlas", channels: [], templateRun: { at: new Date(Date.now() - 3600_000).toISOString(), state: "applied", template: TEMPLATE, result: "failed", steps, needs: [], restart: null } as never });
const ACCESS = { open: true, doctorChat: true, templateRepair: true, origin: null, freeWindow: false, pending: null, at: new Date().toISOString() };

const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const metadata = async () => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, AGENT)))[0]!.metadata!;
const proposals = () => db.select().from(templateProposal).where(eq(templateProposal.organizationId, ORG)).orderBy(desc(templateProposal.createdAt));
async function fresh(meta: VmConfigMetadata = APPLIED()) {
  await db.update(vmConfig).set({ metadata: meta }).where(eq(vmConfig.vmId, AGENT));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
  await db.delete(doctorSession).where(eq(doctorSession.organizationId, ORG));
  await db.delete(templateProposal).where(eq(templateProposal.organizationId, ORG));
  await db.delete(event).where(eq(event.organizationId, ORG));
  await db.update(vm).set({ software: { features: FEATURES } as never, status: "running" }).where(eq(vm.id, AGENT));
  await db.update(vm).set({ status: "running", lastSeenAt: new Date(), access: ACCESS as never }).where(eq(vm.id, FW));
}
/** A repair session as the console has it once the firewall ran it. */
async function session(state: "running" | "ended" | "proposed" = "ended", over: Partial<typeof doctorSession.$inferInsert> = {}) {
  const id = cuid();
  await db.insert(doctorSession).values({ id, organizationId: ORG, vmId: AGENT, firewallVmId: FW, kind: "template-repair", cli: "claude", credentialId: CRED, model: "claude-opus-5-5", summary: "x", createdBy: OWNER, state, ...over });
  return id;
}
const pack = (over: Record<string, unknown> = {}) => ({ base: BASE_HASH, files: [{ path: GH.path, executable: true, content: REPAIRED }], before: [{ path: GH.path, executable: true, content: "what the agent says it had" }], steps: ["gh"], ...over });
const body = (sessionId: string, over: Record<string, unknown> = {}) => ({ sessionId, vmId: AGENT, template: TEMPLATE, step: "gh", sentBy: OWNER, pack: pack(), ...over });
async function send(payload: unknown, key = fwKeys.privateKey, vmId = FW, raw?: string) {
  const token = await signJwt({ vmId }, key);
  const response = await POST(new Request("http://test/api/vm-agent/template-proposal", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: raw ?? JSON.stringify(payload) }));
  return { status: response.status, json: (await response.json().catch(() => ({}))) as { message?: string; id?: string } };
}
const report = (kind: string, sessionId: string | undefined, steps: ReturnType<typeof ran>, repaired?: string[]) =>
  templateReportBodySchema.parse({ kind, template: TEMPLATE, ...(sessionId ? { session: sessionId } : {}), report: { result: steps.some((s) => s.status === "failed") ? "failed" : "ok", steps, ...(repaired ? { repaired } : {}) } });
const agentRow = () => ({ id: AGENT, organizationId: ORG, name: "atlas", role: "openclaw" });

async function main() {
  ORG = await createThrowawayOrg("tplrepair");
  OTHER_ORG = await createThrowawayOrg("tplrepair2");
  await db.insert(user).values([{ id: OWNER, name: "Anna Owner", email: `${OWNER}@example.com` }, { id: STRANGER, name: "Stranger", email: `${STRANGER}@example.com` }]);
  await db.insert(member).values([{ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() }, { id: cuid(), organizationId: OTHER_ORG, userId: STRANGER, role: "owner", createdAt: new Date() }]);
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tplrepair-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: ACCESS as never, ...box },
    { id: AGENT, organizationId: ORG, name: "atlas", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: agentKeys.publicKey, software: { features: FEATURES } as never, ...box },
    { id: FOREIGN_FW, organizationId: OTHER_ORG, name: `mitm-tplrepair-${FOREIGN_FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: foreignKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: FOREIGN_AGENT, organizationId: OTHER_ORG, name: "foreign", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.5", vmPublicKey: generateEd25519Keypair().publicKey, software: { features: FEATURES } as never, ...box },
  ]);
  await db.insert(vmConfig).values([{ id: cuid(), vmId: AGENT, metadata: APPLIED() }, { id: cuid(), vmId: FOREIGN_AGENT, metadata: APPLIED() }]);
  await db.insert(llmCredential).values({ id: CRED, organizationId: ORG, provider: "anthropic", kind: "api_key", state: "active" });

  try {
    console.log("Starting a repair of a step");
    await check("the card offers the step the run stopped at to an owner, and not to a member", async () => {
      await fresh();
      const m = await metadata();
      const agent = { id: AGENT, features: FEATURES, status: "running" };
      assert.deepEqual(agentTemplateView(m, agent, { memberRole: "owner" }).repair?.step, "build-tools");
      assert.equal(agentTemplateView(m, agent, { memberRole: "member" }).repair, null);
      // A step the run could do without is offered when no required step failed.
      await fresh(APPLIED(ran({ gh: "failed", uv: "failed" })));
      assert.equal(agentTemplateView(await metadata(), agent, { memberRole: "owner" }).repair?.step, "gh");
      await fresh(APPLIED(ran()));
      assert.equal(agentTemplateView(await metadata(), agent, { memberRole: "owner" }).repair, null);
    });
    await check("the start sends the firewall the kind and the step, and records a template-repair session", async () => {
      await fresh();
      const page = await runDoctorGet(ORG, owner(), AGENT);
      assert.deepEqual([page.templateRepair?.step, page.templateRepair?.blocked], ["build-tools", null]);
      const { sessionId } = await runDoctorStart(ORG, owner(), { vmId: AGENT, cli: "claude", credentialId: CRED, model: page.credentials[0]!.models[0]!.id, step: "build-tools" });
      const [row] = await db.select().from(doctorSession).where(eq(doctorSession.id, sessionId));
      assert.equal(row!.kind, "template-repair");
      const [command] = await db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, "doctor.propose")));
      assert.deepEqual([command!.payload.kind, command!.payload.step, command!.payload.vmId], ["template-repair", "build-tools", AGENT]);
      // Nothing about the template travels with it: the firewall asks the agent.
      assert.deepEqual(Object.keys(command!.payload).sort(), ["changeId", "cli", "credentialId", "kind", "model", "sessionId", "step", "vmId"]);
    });
    await check("refused before anything is sent: another step, no failed step, an old firewall, an old agent, a member", async () => {
      const start = (step: string, actor = owner()) => runDoctorStart(ORG, actor, { vmId: AGENT, cli: "claude", credentialId: CRED, model: "claude-opus-5-5", step });
      await fresh();
      await assert.rejects(start("gh"), /isn’t the step that failed/);
      await assert.rejects(start("build-tools", { ...owner(), memberRole: "member" as never }));
      await fresh(APPLIED(ran()));
      await assert.rejects(start("build-tools"), /No template step has failed/);
      await fresh();
      await db.update(vm).set({ access: { ...ACCESS, templateRepair: false } as never }).where(eq(vm.id, FW));
      await assert.rejects(start("build-tools"), /Update your firewall first/);
      await fresh();
      await db.update(vm).set({ software: { features: ["templates", "doctor_v1"] } as never }).where(eq(vm.id, AGENT));
      await assert.rejects(start("build-tools"), /Update this agent first/);
      assert.equal((await db.select().from(firewallCommand).where(eq(firewallCommand.mitmVmId, FW))).length, 0);
      assert.equal((await db.select().from(doctorSession).where(eq(doctorSession.organizationId, ORG))).length, 0);
    });

    console.log("The agent's report after a repair");
    await check("taken only for a repair this server recorded for this agent: the step holds, and the card says it was repaired", async () => {
      await fresh();
      const id = await session("running");
      assert.equal(await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools", "not-a-step"])), "ok");
      const m = await metadata();
      assert.equal(m.templateRun!.steps.find((s) => s.id === "build-tools")!.status, "ok");
      assert.equal(m.templateRun!.result, "changed");
      assert.deepEqual(m.templateRepaired?.steps, ["build-tools"]);
      assert.equal(m.templateRepaired?.sessionId, id);
      const view = agentTemplateView(m, { id: AGENT, features: FEATURES, status: "running" }, { memberRole: "owner" });
      assert.deepEqual([view.state, view.repair, view.repaired], ["applied", null, ["build-tools"]]);
      const [line] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.step_repaired")));
      assert.deepEqual((line!.payload as { steps: string[] }).steps, ["build-tools"]);
    });
    await check("ignored: no session, an unknown one, another agent's, another kind of session, one that was only proposed", async () => {
      await fresh();
      // Everything but the count of reports this hour, which goes up for an ignored one too.
      const kept = async () => JSON.stringify({ ...(await metadata()), templateReports: undefined });
      const before = await kept();
      const other = await session("ended", { vmId: FW });
      const plain = await session("ended", { kind: "repair-agent" });
      const waiting = await session("proposed");
      for (const id of [undefined, "no-such-session-0000", other, plain, waiting]) assert.equal(await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools"])), "ignored", String(id));
      assert.equal(await kept(), before);
    });
    await check("a repair that did not help leaves the step failed; a later check with no repaired step takes the line away", async () => {
      await fresh();
      const id = await session();
      await recordTemplateReport(agentRow(), report("repair", id, ran({ "build-tools": "failed" }), ["build-tools"]));
      let m = await metadata();
      assert.equal(m.templateRun!.steps.find((s) => s.id === "build-tools")!.status, "failed");
      assert.deepEqual(m.templateRepaired?.steps, ["build-tools"]);
      // Applied again: the agent runs the template's own scripts and says so by naming no repaired step.
      await recordTemplateReport(agentRow(), report("verify", undefined, ran()));
      m = await metadata();
      assert.equal(m.templateRepaired, undefined);
      // The same from the report of a run: an apply starts from the template's own files.
      await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools"]));
      assert.deepEqual((await metadata()).templateRepaired?.steps, ["build-tools"]);
      await recordTemplateReport(agentRow(), report("run", undefined, ran()));
      assert.equal((await metadata()).templateRepaired, undefined);
      // An update shipped other files for the template: the agent says its repair is outdated, the line goes, and Activity says why.
      await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools"]));
      await recordTemplateReport(agentRow(), templateReportBodySchema.parse({ kind: "verify", template: TEMPLATE, report: { result: "ok", steps: ran(), repairOutdated: true } }));
      assert.equal((await metadata()).templateRepaired, undefined);
      assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.repair_outdated")))).length, 1);
      // The same when steps run again are what finds it (Try again), or a run: the line goes and Activity says so once each time.
      for (const kind of ["rerun", "run"] as const) {
        await db.delete(event).where(eq(event.organizationId, ORG));
        await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools"]));
        if (kind === "rerun") await db.update(vmConfig).set({ metadata: { ...(await metadata()), templateRerun: { grantId: null, steps: ["build-tools"], at: new Date().toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
        await recordTemplateReport(agentRow(), templateReportBodySchema.parse({ kind, template: TEMPLATE, report: { result: "ok", steps: ran(), repairOutdated: true } }));
        assert.equal((await metadata()).templateRepaired, undefined, kind);
        assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.repair_outdated")))).length, 1, kind);
      }
      // A run that still names the step as repaired keeps the line.
      await recordTemplateReport(agentRow(), report("repair", id, ran(), ["build-tools"]));
      await recordTemplateReport(agentRow(), report("run", undefined, ran(), ["build-tools"]));
      assert.deepEqual((await metadata()).templateRepaired?.steps, ["build-tools"]);
    });

    console.log("The proposal route");
    await check("a pack from the organization's firewall is kept, with this server's own copy as the other side", async () => {
      await fresh();
      const id = await session();
      const sent = await send(body(id));
      assert.equal(sent.status, 200, sent.json.message);
      const [row] = await proposals();
      assert.deepEqual([row!.organizationId, row!.template, row!.templateName, row!.baseHash, row!.vmId, row!.agentName, row!.step, row!.sentByUserId], [ORG, TEMPLATE, "Software factory", BASE_HASH, AGENT, "Atlas", "gh", OWNER]);
      assert.deepEqual(row!.files, [{ path: GH.path, executable: true, content: REPAIRED }]);
      assert.equal(row!.before[0]!.content, GH.content, "what the agent said it had before is not used");
      assert.ok(Math.abs(row!.expiresAt.getTime() - Date.now() - 30 * 86_400_000) < 60_000);
      const detail = await getTemplateProposal(owner(), row!.id);
      assert.deepEqual([detail.changes.length, detail.changes[0]!.before, detail.copyBlocked, detail.sentBy], [1, GH.content, null, "Anna Owner"]);
      // Which step the file belongs to is this server's own reading, and it is the repaired step's.
      assert.deepEqual([row!.fileSteps, detail.changes[0]!.steps, detail.changes[0]!.outside, detail.outside], [{ [GH.path]: ["gh"] }, ["gh"], false, false]);
      assert.equal((await listTemplateProposals(owner())).length, 1);
      const [line] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.proposal_received")));
      assert.ok(line);
      // Nothing was applied to anything: the agent's record and the organization's templates are as they were.
      assert.equal((await metadata()).template, TEMPLATE);
      assert.equal((await db.select().from(orgTemplate).where(eq(orgTemplate.organizationId, ORG))).length, 0);
      assert.equal((await db.select().from(firewallCommand).where(eq(firewallCommand.mitmVmId, FW))).length, 0);
    });
    await check("sending again replaces the same proposal", async () => {
      await fresh();
      const id = await session();
      await send(body(id));
      const again = await send(body(id, { pack: pack({ files: [{ path: GH.path, executable: true, content: `${REPAIRED}# second\n` }] }) }));
      assert.equal(again.status, 200);
      const rows = await proposals();
      assert.equal(rows.length, 1);
      assert.ok(rows[0]!.files[0]!.content.endsWith("# second\n"));
      assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.proposal_received")))).length, 1, "one line on Activity, not one a send");
    });
    await check("the organization is the firewall's own: another organization's firewall, an agent's token and no token are refused", async () => {
      await fresh();
      const id = await session();
      const foreign = await send(body(id), foreignKeys.privateKey, FOREIGN_FW);
      assert.equal(foreign.status, 422);
      assert.match(foreign.json.message ?? "", /no repair of a template step with this session/);
      assert.equal((await send(body(id), agentKeys.privateKey, AGENT)).status, 403);
      assert.equal((await send(body(id), foreignKeys.privateKey, FW)).status, 401);
      // A body that names another organization's agent, or carries an organization, changes nothing.
      assert.equal((await send(body(id, { vmId: FOREIGN_AGENT }))).status, 422);
      assert.equal((await send({ ...body(id), organizationId: OTHER_ORG })).status, 400);
      assert.equal((await proposals()).length, 0);
      assert.equal((await db.select().from(templateProposal).where(eq(templateProposal.organizationId, OTHER_ORG))).length, 0);
    });
    await check("the session has to be a template repair of this agent that has ended", async () => {
      await fresh();
      for (const [id, why] of [
        [await session("running"), /hasn’t ended yet/],
        [await session("ended", { kind: "repair-agent" }), /no repair of a template step/],
        [await session("ended", { createdAt: new Date(Date.now() - 9 * 86_400_000) }), /too old/],
        ["no-such-session-0000", /no repair of a template step/],
      ] as const) {
        const out = await send(body(id));
        assert.equal(out.status, 422);
        assert.match(out.json.message ?? "", why);
      }
      assert.equal((await proposals()).length, 0);
    });
    await check("a strict form: unknown fields, template.yaml, paths outside a template, sizes and counts are refused", async () => {
      await fresh();
      const id = await session();
      const file = (path: string, content = "x") => ({ path, executable: false, content });
      for (const [name, payload] of Object.entries({
        "an unknown field": { ...body(id), apply: true },
        "an unknown field in the pack": body(id, { pack: { ...pack(), template: "name: x" } }),
        "an unknown field in a file": body(id, { pack: pack({ files: [{ ...file("scripts/a.sh"), mode: "4755" }] }) }),
        "template.yaml": body(id, { pack: pack({ files: [file("template.yaml", "name: software-factory\nsteps: []\n")] }) }),
        "a path outside": body(id, { pack: pack({ files: [file("scripts/../../../etc/cron.d/x")] }) }),
        "an absolute path": body(id, { pack: pack({ files: [file("/etc/passwd")] }) }),
        "markup in a path": body(id, { pack: pack({ files: [file("scripts/<img src=x onerror=alert(1)>")] }) }),
        "a file over 64 KB": body(id, { pack: pack({ files: [file("scripts/a.sh", "x".repeat(64 * 1024 + 1))] }) }),
        "over 40 files": body(id, { pack: pack({ files: Array.from({ length: 41 }, (_, i) => file(`files/f${i}`)) }) }),
        "over 256 KB in all": body(id, { pack: pack({ files: Array.from({ length: 5 }, (_, i) => file(`files/f${i}`, "x".repeat(60 * 1024))) }) }),
        "no files": body(id, { pack: pack({ files: [] }) }),
        "a base that is not a hash": body(id, { pack: pack({ base: "latest" }) }),
        "a step that is not an id": body(id, { step: "gh; rm -rf /" }),
        "a template that is not an id": body(id, { template: "../software-factory" }),
      })) {
        const out = await send(payload);
        assert.equal(out.status, 400, name);
      }
      assert.equal((await send(null, fwKeys.privateKey, FW, "{not json")).status, 400);
      assert.equal((await send(null, fwKeys.privateKey, FW, JSON.stringify({ ...body(id), pad: "x".repeat(PROPOSAL_BODY_BYTES) }))).status, 413);
      assert.equal((await proposals()).length, 0);
    });
    await check("the same checks as a template an owner types: a secret, a broken template, files that are not a change", async () => {
      await fresh();
      const id = await session();
      const refused = async (over: Record<string, unknown>, why: RegExp) => {
        const out = await send(body(id, over));
        assert.equal(out.status, 422, JSON.stringify(over).slice(0, 80));
        assert.match(out.json.message ?? "", why);
      };
      await refused({ pack: pack({ files: [{ path: GH.path, executable: true, content: `${GH.content}\nexport GITHUB_TOKEN=ghp_${"a1B2".repeat(9)}\n` }] }) }, /looks like a secret/);
      // A script a step names, made not executable... still text; but a file that is not text is refused.
      await refused({ pack: pack({ files: [{ path: GH.path, executable: true, content: "a\u0000b" }] }) }, /not a text file/);
      await refused({ pack: pack({ files: [{ path: GH.path, executable: GH.executable, content: GH.content }] }) }, /nothing was changed/);
      await refused({ pack: pack({ base: "a".repeat(64) }) }, /aren’t the ones ControlClaw has now/);
      await refused({ step: "no-such-step" }, /no step with this name/);
      await refused({ template: "chief-of-staff" }, /another template now/);
      assert.equal((await proposals()).length, 0);
    });
    await check("a changed file that is not the repaired step's is kept and flagged, whatever the agent said about its steps", async () => {
      await fresh();
      const id = await session();
      const uv = BASE.find((f) => f.path === "scripts/uv-apply.sh")!;
      const lib = BASE.find((f) => f.path === "scripts/lib.sh")!;
      const files = [{ path: GH.path, executable: true, content: REPAIRED }, { path: uv.path, executable: true, content: `${uv.content}\n# also changed\n` }, { path: lib.path, executable: lib.executable, content: `${lib.content}\n# a shared file\n` }, { path: "files/extra-note.md", executable: false, content: "added\n" }];
      // The agent says only the repaired step changed. That is not taken from it.
      assert.equal((await send(body(id, { pack: pack({ files, steps: ["gh"] }) }))).status, 200);
      const [row] = await proposals();
      assert.deepEqual(row!.fileSteps[GH.path], ["gh"]);
      assert.deepEqual(row!.fileSteps[uv.path], ["uv"]);
      assert.deepEqual(row!.fileSteps["files/extra-note.md"], []);
      const detail = await getTemplateProposal(owner(), row!.id);
      const flagged = Object.fromEntries(detail.changes.map((f) => [f.path, f.outside]));
      assert.deepEqual([flagged[GH.path], flagged[uv.path], flagged[lib.path], flagged["files/extra-note.md"], detail.outside], [false, true, true, true, true]);
      assert.equal((await listTemplateProposals(owner()))[0]!.outside, true);
    });
    await check("two sends of one session at the same moment are one proposal and no error", async () => {
      await fresh();
      const id = await session();
      const both = await Promise.all([send(body(id)), send(body(id)), send(body(id))]);
      assert.deepEqual(both.map((r) => r.status), [200, 200, 200]);
      assert.equal(new Set(both.map((r) => r.json.id)).size, 1);
      assert.equal((await proposals()).length, 1);
      assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "template.proposal_received")))).length, 1);
    });
    await check("the scheduled sweep removes proposals past their 30 days in every organization, and only those", async () => {
      await fresh();
      await send(body(await session()));
      const old = { template: TEMPLATE, templateName: "x", baseHash: BASE_HASH, vmId: AGENT, agentName: "Atlas", step: "gh", files: [], before: [] };
      await db.insert(templateProposal).values([{ ...old, id: cuid(), organizationId: ORG, sessionId: cuid(), expiresAt: new Date(Date.now() - 1000) }, { ...old, id: cuid(), organizationId: OTHER_ORG, sessionId: cuid(), expiresAt: new Date(Date.now() - 86_400_000) }]);
      const swept = await sweepTemplateProposals();
      assert.ok(swept.removed >= 2);
      assert.equal((await proposals()).length, 1);
      assert.equal((await db.select().from(templateProposal).where(eq(templateProposal.organizationId, OTHER_ORG))).length, 0);
    });
    await check("who sent it is kept only when that person is a member of the firewall's organization", async () => {
      await fresh();
      const id = await session();
      assert.equal((await send(body(id, { sentBy: STRANGER }))).status, 200);
      assert.equal((await proposals())[0]!.sentByUserId, null);
    });
    await check("an organization keeps a limited number, and an expired one is gone", async () => {
      await fresh();
      const filler = { organizationId: ORG, template: TEMPLATE, templateName: "x", baseHash: BASE_HASH, vmId: AGENT, agentName: "Atlas", step: "gh", files: [], before: [] };
      await db.insert(templateProposal).values(Array.from({ length: PROPOSAL_LIMIT }, () => ({ ...filler, id: cuid(), sessionId: cuid(), expiresAt: new Date(Date.now() + 86_400_000) })));
      const id = await session();
      const full = await send(body(id));
      assert.equal(full.status, 422);
      assert.match(full.json.message ?? "", /at most/);
      await db.update(templateProposal).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(templateProposal.organizationId, ORG));
      assert.equal((await listTemplateProposals(owner())).length, 0);
      assert.equal((await proposals()).length, 0, "expired proposals are deleted when the list is read");
      assert.equal((await send(body(id))).status, 200);
    });

    console.log("Reading a proposal");
    await check("owners and admins only, and only their own organization's", async () => {
      await fresh();
      await send(body(await session()));
      const [row] = await proposals();
      const stranger = { userId: STRANGER, organizationId: OTHER_ORG, memberRole: "owner" as const };
      await assert.rejects(getTemplateProposal(stranger, row!.id));
      await assert.rejects(deleteTemplateProposal(stranger, row!.id));
      assert.equal((await listTemplateProposals(stranger)).length, 0);
      assert.equal(await proposalDraft(stranger, row!.id), null);
      for (const attempt of [() => listTemplateProposals({ ...owner(), memberRole: "member" }), () => getTemplateProposal({ ...owner(), memberRole: "member" }, row!.id), () => deleteTemplateProposal({ ...owner(), memberRole: "member" }, row!.id), () => proposalDraft({ ...owner(), memberRole: "member" }, row!.id)]) await assert.rejects(attempt());
      assert.equal((await proposals()).length, 1);
    });
    await check("copying opens the template's files with the change in them, and saving goes through the ordinary save", async () => {
      await fresh();
      await send(body(await session()));
      const [row] = await proposals();
      const draft = await proposalDraft(owner(), row!.id);
      assert.ok(draft);
      assert.equal(draft.files.length, BASE.length);
      assert.equal(draft.files.find((f) => f.path === GH.path)!.content, REPAIRED);
      assert.equal(draft.files.find((f) => f.path === "template.yaml")!.content, BASE.find((f) => f.path === "template.yaml")!.content);
      assert.equal((await db.select().from(orgTemplate).where(eq(orgTemplate.organizationId, ORG))).length, 0, "opening the editor saves nothing");
      const saved = await saveOrgTemplate(owner(), { name: draft.name, files: draft.files }, { secretNames: async () => ["GITHUB_TOKEN"] });
      assert.ok(saved.ok, saved.ok ? "" : saved.problems.join("; "));
      await db.delete(orgTemplate).where(eq(orgTemplate.organizationId, ORG));
    });
    await check("deleting removes it; a deleted agent leaves the proposal readable without a link", async () => {
      await fresh();
      await send(body(await session()));
      const [row] = await proposals();
      await db.update(templateProposal).set({ vmId: "gone-agent" }).where(eq(templateProposal.id, row!.id));
      assert.equal((await getTemplateProposal(owner(), row!.id)).vmId, null);
      await deleteTemplateProposal(owner(), row!.id);
      assert.equal((await proposals()).length, 0);
      await assert.rejects(getTemplateProposal(owner(), row!.id));
    });
    await check("the comparison is lines of text", async () => {
      assert.deepEqual(diffLines("a\nb\nc", "a\nB\nc\nd"), [{ kind: "same", text: "a" }, { kind: "del", text: "b" }, { kind: "add", text: "B" }, { kind: "same", text: "c" }, { kind: "add", text: "d" }]);
      assert.deepEqual(diffLines(null, "<script>x</script>"), [{ kind: "add", text: "<script>x</script>" }]);
    });
  } finally {
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, STRANGER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

void main();
