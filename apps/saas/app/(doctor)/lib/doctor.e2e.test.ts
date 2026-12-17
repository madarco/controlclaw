import assert from "node:assert/strict";
import { call } from "@orpc/server";
import { auth } from "@/lib/auth";
import { doctorRouter } from "./doctor.rpc";
import { INCLUDED_MODELS } from "@/app/(llm)/lib/included-ai";
import { doctorModelsForCli } from "./doctor.schema";
import { CURATED_MODELS } from "@/app/(llm)/lib/model-choices";
import { setDoctorCatalogFetch } from "./doctor-models.server";
import { and, eq, sql } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { doctorSession } from "@/lib/db/schema/doctor";
import { llmCredential } from "@/lib/db/schema/llm";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST } from "../api/vm-agent/doctor/route";
import {
  runDoctorStart,
  runDoctorGet,
  runDoctorStatus,
  runDoctorCommand,
  onDoctorCommandResult,
} from "./doctor.server";
const keys = generateEd25519Keypair();
const agentKeys = generateEd25519Keypair();
const owner = { userId: cuid(), memberRole: "owner" };
const member = { userId: cuid(), memberRole: "member" };
let org = "",
  other = "";
const realGetSession = auth.api.getSession;
let rpcActor: { organizationId: string; memberRole: string } | null = null;
Object.assign(auth.api, {
  getSession: async () =>
    rpcActor
      ? {
          user: { id: owner.userId, email: "doctor-test@example.invalid" },
          session: {
            id: "doctor-test",
            activeOrganizationId: rpcActor.organizationId,
            activeTeamId: null,
          },
          memberRole: rpcActor.memberRole,
          teamIds: [],
        }
      : null,
});
const rpcContext = { context: { headers: new Headers() } };
async function main() {
  org = await createThrowawayOrg("doctor");
  other = await createThrowawayOrg("doctor-other");
  const firewallId = cuid(),
    agentId = cuid(),
    credentialId = cuid();
  const shared = {
    organizationId: org,
    provider: "hetzner" as const,
    status: "running" as const,
    ramGb: 4,
    zone: "eu" as const,
    serverType: "cx23" as const,
    secured: true,
  };
  await db.insert(vm).values([
    {
      ...shared,
      id: firewallId,
      name: `doctor-fw-${firewallId}`,
      role: "mitm",
      vmPublicKey: keys.publicKey,
      lastSeenAt: new Date(),
    },
    {
      ...shared,
      id: agentId,
      name: `doctor-agent-${agentId}`,
      role: "openclaw",
      vmPublicKey: agentKeys.publicKey,
      software: {
        agent: null,
        release: null,
        openclaw: null,
        features: ["doctor_v1"],
      },
    },
  ]);
  await db.insert(llmCredential).values({
    id: credentialId,
    organizationId: org,
    provider: "anthropic",
    kind: "api_key",
    state: "active",
  });
  const input = {
    vmId: agentId,
    credentialId,
    cli: "claude" as const,
    model: "claude-sonnet-5-5",
  };
  // No agent answers yet: the hand-kept list.
  let catalogReads = 0;
  setDoctorCatalogFetch(async () => {
    catalogReads++;
    throw new Error("agent unreachable");
  });
  await assert.rejects(
    () => runDoctorStart(org, member, input),
    /can’t manage/,
  );
  await assert.rejects(() => runDoctorStart(other, owner, input), /not found/);
  assert.equal((await runDoctorGet(org, member, agentId)).canManage, false);
  const { sessionId } = await runDoctorStart(org, owner, input);
  await assert.rejects(
    () => call(doctorRouter.get, { vmId: agentId }, rpcContext),
    (e: unknown) => (e as { code: string }).code === "UNAUTHORIZED",
  );
  rpcActor = { organizationId: org, memberRole: "member" };
  await assert.rejects(
    () => call(doctorRouter.start, input, rpcContext),
    /can’t manage/,
  );
  await assert.rejects(
    () => call(doctorRouter.confirm, { sessionId, code: "123456" }, rpcContext),
    /can’t manage/,
  );
  await assert.rejects(
    () => call(doctorRouter.stop, { sessionId }, rpcContext),
    /can’t manage/,
  );
  await assert.rejects(
    () => call(doctorRouter.terminal, { sessionId }, rpcContext),
    /can’t manage/,
  );
  assert.equal(
    (await call(doctorRouter.get, { vmId: agentId }, rpcContext)).canManage,
    false,
  );
  assert.equal(
    (await call(doctorRouter.status, { sessionId }, rpcContext))
      .session.id,
    sessionId,
  );
  rpcActor = { organizationId: other, memberRole: "owner" };
  await assert.rejects(
    () => call(doctorRouter.get, { vmId: agentId }, rpcContext),
    /not found/,
  );
  await assert.rejects(
    () => call(doctorRouter.terminal, { sessionId }, rpcContext),
    /not found/,
  );
  rpcActor = { organizationId: org, memberRole: "owner" };
  await assert.rejects(
    () => call(doctorRouter.terminal, { sessionId }, rpcContext),
    /running Doctor session/,
  );

  for (const action of ["confirm", "stop"] as const)
    await assert.rejects(
      () => runDoctorCommand(org, member, sessionId, action),
      /can’t manage/,
    );
  await assert.rejects(
    () => runDoctorStatus(other, owner, sessionId),
    /not found/,
  );
  await assert.rejects(() => runDoctorStart(org, owner, input), /already has/);
  const firewall = (await db.query.vm.findFirst({
    where: eq(vm.id, firewallId),
  }))!;
  const command = (await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.organizationId, org),
      eq(firewallCommand.action, "doctor.propose"),
    ),
  }))!;
  assert.equal(command.payload.kind, "repair-agent", "the proposal names the kind");
  await onDoctorCommandResult(firewall, {
    ...command,
    result: {
      ok: true,
      message: "",
      status: "awaiting_code",
      data: {
        sentVia: "telegram:test",
        attemptsLeft: 5,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      },
    },
  });
  await onDoctorCommandResult(firewall, {
    ...command,
    result: {
      ok: true,
      message: "",
      status: "invalid_code",
      data: { attemptsLeft: 4 },
    },
  });
  assert.equal(
    (await runDoctorStatus(org, owner, sessionId)).session.attemptsLeft,
    4,
  );
  await onDoctorCommandResult(firewall, {
    ...command,
    result: {
      ok: true,
      message: "",
      status: "running",
      data: { expiresAt: new Date(Date.now() + 7200000).toISOString() },
    },
  });
  await onDoctorCommandResult(firewall, {
    ...command,
    action: "doctor.confirm",
    result: { ok: false, message: "Code expired", status: "expired" },
  });
  assert.equal(
    (await runDoctorStatus(org, owner, sessionId)).session.state,
    "running",
    "late duplicate confirmation cannot fail an active repair",
  );
  const upload = async (token: string, body: unknown) =>
    POST(
      new Request("http://test/api/vm-agent/doctor", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  const token = await signJwt({ vmId: firewallId }, keys.privateKey);
  const batch = { sessionId, state: "running" };
  assert.equal((await upload(token, { ...batch, events: [{ seq: 1, kind: "text", text: "private-transcript-marker" }] })).status, 400);
  assert.equal((await upload(token, { ...batch, endReason: "private-transcript-marker" })).status, 400);
  assert.equal((await db.execute(sql`SELECT to_regclass('public.doctor_event') AS table_name`)).rows[0].table_name, null);
  const columns = await db.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'doctor_session'`);
  assert.ok(!columns.rows.some((r: { column_name: string }) => r.column_name === "problem"));
  const records = await db.execute(sql`SELECT row_to_json(s)::text AS body FROM doctor_session s WHERE organization_id=${org} UNION ALL SELECT row_to_json(c)::text FROM firewall_command c WHERE organization_id=${org} UNION ALL SELECT row_to_json(e)::text FROM event e WHERE organization_id=${org}`);
  assert.ok(!JSON.stringify(records.rows).includes("private-transcript-marker"));
  assert.ok(!("events" in doctorRouter) && !("send" in doctorRouter));
  assert.ok(!("problem" in command.payload));
  assert.equal((await upload("invalid", batch)).status, 401);
  assert.equal(
    (
      await upload(
        await signJwt({ vmId: agentId }, agentKeys.privateKey),
        batch,
      )
    ).status,
    403,
  );
  const otherFirewallId = cuid();
  await db.insert(vm).values({
    ...shared,
    organizationId: other,
    id: otherFirewallId,
    name: `doctor-other-${otherFirewallId}`,
    role: "mitm",
    vmPublicKey: keys.publicKey,
  });
  assert.equal(
    (
      await upload(
        await signJwt({ vmId: otherFirewallId }, keys.privateKey),
        batch,
      )
    ).status,
    404,
    "another organization's authenticated firewall cannot upload",
  );
  assert.equal((await upload(token, batch)).status, 200);
  assert.equal((await upload(token, batch)).status, 200);
  assert.equal(
    (await upload(token, { ...batch, sessionId: cuid() })).status,
    404,
  );
  assert.equal(
    (
      await upload(token, {
        sessionId,
        events: [{ seq: -1, kind: "text", text: "bad" }],
      })
    ).status,
    400,
  );
  await upload(token, {
    sessionId,
    state: "ended",
    endReason: "Stopped by the owner.",
  });
  await upload(token, { sessionId, state: "running" });
  assert.equal(
    (await runDoctorStatus(org, owner, sessionId)).session.state,
    "ended",
    "late events cannot resurrect a session",
  );
  const audit = await db.query.event.findMany({
    where: and(eq(event.organizationId, org), eq(event.type, "doctor.ended")),
  });
  assert.equal(audit.length, 1, "end event is idempotent");
  await db
    .update(vm)
    .set({
      software: { agent: null, release: null, openclaw: null, features: [] },
    })
    .where(eq(vm.id, agentId));
  await assert.rejects(
    () => runDoctorStart(org, owner, input),
    /Update this agent/,
  );
  await db
    .update(vm)
    .set({
      software: {
        agent: null,
        release: null,
        openclaw: null,
        features: ["doctor_v1"],
      },
    })
    .where(eq(vm.id, agentId));
  // Anthropic key, no agent answering: the hand-kept list, Opus 5.5 first; an unknown model is refused.
  const ended = async (id: string) =>
    db.update(doctorSession).set({ state: "ended" }).where(eq(doctorSession.id, id));
  const anthropic = (await runDoctorGet(org, owner, agentId)).credentials.find((c) => c.id === credentialId)!;
  assert.deepEqual(anthropic.models, CURATED_MODELS.anthropic);
  assert.equal(anthropic.models[0].id, "claude-opus-5-5");
  await assert.rejects(
    () => runDoctorStart(org, owner, { ...input, model: "claude-made-up-9" }),
    /models offered for this credential/,
  );
  assert.ok(catalogReads > 0, "an unlisted model makes the console ask the agents before refusing it");
  // An agent answers: its catalog, filtered, replaces the fallback.
  const asked: string[] = [];
  setDoctorCatalogFetch(async (box, provider) => {
    asked.push(`${box.id}:${provider}`);
    return provider === "anthropic"
      ? [
          { id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5" },
          { id: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ]
      : [];
  });
  rpcActor = { organizationId: org, memberRole: "member" };
  const live = await call(doctorRouter.models, { vmId: agentId }, rpcContext);
  rpcActor = null;
  assert.deepEqual(asked, [`${agentId}:anthropic`], "the agent being repaired, for the providers in use");
  assert.deepEqual(
    live.credentials.find((c) => c.id === credentialId)!.models.map((m) => m.id),
    ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6"],
  );
  assert.deepEqual(
    (await runDoctorGet(org, owner, agentId)).credentials.find((c) => c.id === credentialId)!.models.map((m) => m.id),
    ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6"],
    "the poll reads the cache the live read filled, without asking again",
  );
  assert.equal(asked.length, 1);
  await ended((await runDoctorStart(org, owner, { ...input, model: "claude-sonnet-4-6" })).sessionId);
  await ended((await runDoctorStart(org, owner, { ...input, model: "claude-haiku-4-5" })).sessionId);
  await assert.rejects(
    () => runDoctorStart(org, owner, { ...input, model: "claude-made-up-9" }),
    /models offered for this credential/,
  );
  setDoctorCatalogFetch(async () => {
    throw new Error("agent unreachable");
  });
  await db
    .update(llmCredential)
    .set({ provider: "controlclaw_included" })
    .where(eq(llmCredential.id, credentialId));
  await assert.rejects(
    () => runDoctorStart(org, owner, input),
    /included models/,
  );
  const included = (await runDoctorGet(org, owner, agentId)).credentials.find(
    (c) => c.id === credentialId,
  )!;
  for (const cli of ["claude", "codex", "pi"] as const) {
    const allowed = INCLUDED_MODELS.filter(
      (m) =>
        cli === "pi" ||
        m.id.startsWith(cli === "claude" ? "anthropic/" : "openai/"),
    );
    assert.deepEqual(doctorModelsForCli(included, cli), allowed);
    for (const model of INCLUDED_MODELS) {
      const proposal = { ...input, cli, model: model.id };
      if (!allowed.some((m) => m.id === model.id)) {
        await assert.rejects(
          () => runDoctorStart(org, owner, proposal),
          /included models/,
        );
      } else {
        const started = await runDoctorStart(org, owner, proposal);
        await db
          .update(doctorSession)
          .set({ state: "ended" })
          .where(eq(doctorSession.id, started.sessionId));
      }
    }
    await assert.rejects(
      () =>
        runDoctorStart(org, owner, {
          ...input,
          cli,
          model: "openai/model-outside-the-included-list",
        }),
      /included models/,
    );
  }
  await db
    .update(llmCredential)
    .set({ provider: "vercel_gateway" })
    .where(eq(llmCredential.id, credentialId));
  // A firewall without `doctor_gateway_key` refuses a gateway key: not offered, and refused by name.
  const access = (await db.query.vm.findFirst({ where: eq(vm.id, firewallId) }))?.access;
  assert.equal(
    (await runDoctorGet(org, owner, agentId)).credentials.some((c) => c.id === credentialId),
    false,
  );
  await assert.rejects(() => runDoctorStart(org, owner, { ...input, cli: "claude", model: "anthropic/custom-model" }), /can’t use an AI Gateway key yet/);
  await db.update(vm).set({ access: { ...(access ?? {}), doctorGatewayKey: true } as typeof access }).where(eq(vm.id, firewallId));
  const gateway = (await runDoctorGet(org, owner, agentId)).credentials.find(
    (c) => c.id === credentialId,
  )!;
  assert.equal(
    doctorModelsForCli(gateway, "claude")[0]?.id,
    "anthropic/claude-haiku-4.5",
  );
  assert.equal(
    doctorModelsForCli(gateway, "codex")[0]?.id,
    "openai/gpt-5.4-mini",
  );
  assert.deepEqual(doctorModelsForCli(gateway, "pi"), INCLUDED_MODELS);
  // Suggestions do not restrict an owner's Gateway key to the included catalog.
  for (const cli of ["claude", "codex"] as const) {
    const started = await runDoctorStart(org, owner, {
      ...input,
      cli,
      model: `${cli === "claude" ? "anthropic" : "openai"}/custom-model`,
    });
    await db
      .update(doctorSession)
      .set({ state: "ended" })
      .where(eq(doctorSession.id, started.sessionId));
  }
  await db
    .update(llmCredential)
    .set({ provider: "openai_codex", kind: "oauth" })
    .where(eq(llmCredential.id, credentialId));
  await assert.rejects(
    () => runDoctorStart(org, owner, input),
    /compatible provider credential/,
  );
  const subscription = (
    await runDoctorGet(org, owner, agentId)
  ).credentials.find((c) => c.id === credentialId)!;
  assert.deepEqual(subscription.clis, ["codex", "pi"]);
  // Doctor's own default, not the agents' catalog default.
  const subscriptionModel = "gpt-6.1-sol";
  assert.equal(subscription.models[0]?.id, subscriptionModel);
  assert.deepEqual(subscription.models, CURATED_MODELS.openai_codex);
  for (const cli of ["codex", "pi"] as const) {
    assert.equal(doctorModelsForCli(subscription, cli)[0]?.id, subscriptionModel);
    const started = await runDoctorStart(org, owner, {
      ...input,
      cli,
      model: subscriptionModel,
    });
    await db
      .update(doctorSession)
      .set({ state: "ended" })
      .where(eq(doctorSession.id, started.sessionId));
  }
  await assert.rejects(
    () => runDoctorStart(org, owner, { ...input, cli: "codex", model: "custom-account-model" }),
    /models offered for this credential/,
  );
  await assert.rejects(
    () => runDoctorStart(org, owner, { ...input, cli: "codex", model: "gpt-5.5-pro" }),
    /models offered for this credential/,
    "an API-only tier is not offered on the subscription",
  );
  // An OpenAI key gets the API list, which keeps the Pro tier.
  await db
    .update(llmCredential)
    .set({ provider: "openai", kind: "api_key" })
    .where(eq(llmCredential.id, credentialId));
  const openaiKey = (await runDoctorGet(org, owner, agentId)).credentials.find((c) => c.id === credentialId)!;
  assert.equal(openaiKey.models[0]?.id, "gpt-6.1-sol");
  await ended((await runDoctorStart(org, owner, { ...input, cli: "codex", model: "gpt-5.5-pro" })).sessionId);
  await assert.rejects(
    () => runDoctorStart(org, owner, { ...input, cli: "codex", model: "gpt-made-up" }),
    /models offered for this credential/,
  );
  setDoctorCatalogFetch(null);
  const activeRows = await db.query.doctorSession.findMany({
    where: eq(doctorSession.organizationId, org),
  });
  assert.ok(activeRows.length > 1);
  assert.ok(activeRows.every((row) => row.state === "ended"));
  console.log(
    "Doctor DB tests passed: role and org isolation, feature and credential gates, consent results, metadata-only upload, content rejection, removed content columns, terminal state monotonicity.",
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    Object.assign(auth.api, { getSession: realGetSession });
    for (const id of [org, other])
      if (id) {
        await db.delete(event).where(eq(event.organizationId, id));
        await deleteThrowawayOrg(id);
      }
    await pool.end();
  });
