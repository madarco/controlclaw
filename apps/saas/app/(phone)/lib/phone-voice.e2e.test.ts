import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand, type VmAccessState } from "@/lib/db/schema/vm";
import { user } from "@/lib/db/schema/auth";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { changePhone, getPhone, syncPhoneSnapshot } from "./phone.server";

/**
 * Voice settings of an assigned number (T-phonevoice): one `voice` proposal to the firewall, only
 * when the agent and the firewall both take it, with the speech model checked against the agent.
 */
async function main() {
  const org = await createThrowawayOrg("phone-voice"),
    uid = cuid(),
    fwId = cuid(),
    agentId = cuid();
  const actor = { userId: uid, role: "owner" as const };
  try {
    await db.insert(user).values({ id: uid, email: `${uid}@example.test`, name: "Phone voice test" });
    const box = {
      status: "running" as const,
      provider: "hetzner" as const,
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      lastSeenAt: new Date(),
      vmPublicKey: generateEd25519Keypair().publicKey,
      organizationId: org,
    } satisfies Partial<typeof vm.$inferInsert>;
    const access = (extra: Partial<VmAccessState>) =>
      ({ at: new Date().toISOString(), open: true, origin: null, freeWindow: false, pending: null, devices: [], speechFamilies: true, speechWake: true, ...extra }) as VmAccessState;
    await db.insert(vm).values([
      { ...box, id: fwId, role: "mitm", name: "phone-voice-fw-" + cuid(), phoneSeenAt: new Date(), access: access({}) },
      {
        ...box,
        id: agentId,
        role: "openclaw",
        name: "phone-voice-agent-" + cuid(),
        software: { agent: null, release: null, openclaw: "2026.9.8", features: ["speech_realtime", "speech_live", "speech_wake"] },
      },
    ]);
    const speech = { provider: "gateway" as const, credentialId: "included", model: "openai/gpt-realtime-1.5", maxMinutes: 5 as const };
    const voice = { action: "voice" as const, speech: { ...speech, model: "openai/gpt-live-1" }, wake: { enabled: true, words: ["Jarvis"] }, maxDurationSeconds: 600, maxConcurrentCalls: 1 };

    // No assignment yet.
    await assert.rejects(changePhone(org, actor, voice), /Assign a number first/);
    await syncPhoneSnapshot(org, {
      realtimeSupported: true,
      accountSid: "AC" + "a".repeat(32),
      accountType: "Full",
      status: "connected",
      numbers: [],
      assignment: {
        vmId: agentId,
        numberSid: "PN" + "b".repeat(32),
        number: "+14155550123",
        status: "active",
        allowFrom: [],
        allowAll: false,
        speech,
        maxDurationSeconds: 300,
        maxConcurrentCalls: 1,
      },
      cleanupPending: false,
    });

    // Neither box says it can change the voice in place: the old way, and the page says so.
    assert.equal((await getPhone(org)).agents.find((a) => a.id === agentId)?.voiceEditSupported, false);
    await assert.rejects(changePhone(org, actor, voice), /Update this agent and its firewall/);
    await db.update(vm).set({ access: access({ phoneVoiceEdit: true }) }).where(eq(vm.id, fwId));
    await assert.rejects(changePhone(org, actor, voice), /Update this agent and its firewall/);
    await db
      .update(vm)
      .set({ software: { agent: null, release: null, openclaw: "2026.9.8", features: ["speech_realtime", "speech_live", "speech_wake", "phone_voice_edit"] } })
      .where(eq(vm.id, agentId));
    assert.equal((await getPhone(org)).agents.find((a) => a.id === agentId)?.voiceEditSupported, true);

    // Members cannot; a model the agent cannot run is refused before the firewall sees it.
    await assert.rejects(changePhone(org, { ...actor, role: "member" }, voice));
    await assert.rejects(changePhone(org, actor, { ...voice, speech: { ...speech, model: "openai/gpt-realtime-9" } }), /can’t use that speech model/);

    const { changeId } = await changePhone(org, actor, voice);
    const command = await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.organizationId, org), eq(firewallCommand.action, "phone.propose")),
    });
    assert.deepEqual(command?.payload, {
      kind: "voice",
      speech: voice.speech,
      wake: voice.wake,
      maxDurationSeconds: 600,
      maxConcurrentCalls: 1,
      changeId,
    });
    assert.equal((await getPhone(org)).change?.summary, "Phone: voice settings");
    console.log("Phone voice settings DB: feature gating, model check, roles and the voice proposal passed");
  } finally {
    await deleteThrowawayOrg(org);
    await db.delete(user).where(eq(user.id, uid));
    await pool.end();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
