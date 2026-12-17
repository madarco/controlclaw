import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { agentMeetings } from "@/lib/db/schema/meetings";
import { DEFAULT_MEETING_POLICY } from "@controlclaw/meetings";
import { decryptSecret } from "@/lib/secrets-crypto";
import { changeMeetings, getMeetings } from "./meetings.server";
async function main() {
  const org = await createThrowawayOrg("meetings"),
    foreign = await createThrowawayOrg("meetings-other");
  const agent = cuid(),
    small = cuid(),
    firewall = cuid();
  const owner = { userId: "test-meetings-owner", memberRole: "owner" };
  try {
    const base = {
      organizationId: org,
      provider: "hetzner" as const,
      status: "running" as const,
      zone: "eu" as const,
      serverType: "cx33" as const,
      ramGb: 8,
      secured: true,
    };
    await db.insert(vm).values([
      { ...base, id: agent, name: agent },
      { ...base, id: small, name: small, ramGb: 4 },
      { ...base, id: firewall, name: firewall, role: "mitm" },
    ]);
    await assert.rejects(() =>
      changeMeetings(
        org,
        { ...owner, memberRole: "member" },
        { vmId: agent, action: "save", policy: DEFAULT_MEETING_POLICY },
      ),
    );
    await assert.rejects(() => getMeetings(foreign, owner, agent));
    await assert.rejects(() =>
      changeMeetings(org, owner, {
        vmId: small,
        action: "save",
        policy: DEFAULT_MEETING_POLICY,
      }),
    );
    const login = cuid();
    await db.insert(llmCredential).values([
      {id:login,organizationId:org,provider:"openai_codex",kind:"oauth",state:"active"},
      {id:cuid(),organizationId:foreign,provider:"openai",kind:"api_key",state:"active"},
    ]);
    const choices = (await getMeetings(org,owner,agent)).speechProviders;
    assert.deepEqual(choices,[{provider:"codex",credentialId:login,label:"ChatGPT/Codex · subscription"}]);
    await assert.rejects(()=>changeMeetings(org,owner,{vmId:agent,action:"save",policy:{...DEFAULT_MEETING_POLICY,enabled:true,speech:{provider:"codex",credentialId:"foreign",model:"gpt-realtime",maxMinutes:30}}}));
    const policy = { ...DEFAULT_MEETING_POLICY, enabled: true, defaultMode:"bidi" as const,
      speech:{provider:"codex" as const,credentialId:login,model:"gpt-realtime",maxMinutes:30} };
    const proposed = await changeMeetings(org, owner, {
      vmId: agent,
      action: "save",
      policy,
    });
    assert.equal(proposed.state, "queued");
    assert.equal(proposed.applied, null);
    const settings = await db.query.agentMeetings.findFirst({
      where: eq(agentMeetings.vmId, agent),
    });
    const command = await db.query.firewallCommand.findFirst({
      where: eq(firewallCommand.id, settings!.commandId!),
    });
    assert.equal(command?.action, "meetings.propose");
    assert.deepEqual(Object.keys(command!.payload).sort(), [
      "changeId",
      "policy",
      "revision",
      "vmId",
    ]);
    await assert.rejects(() =>
      changeMeetings(org, owner, { vmId: agent, action: "save", policy }),
    );
    // The firewall sent a code: the dialog gets the change, where it went, its expiry and tries.
    const expiresAt = new Date(Date.now() + 9 * 60_000).toISOString();
    await db.update(firewallCommand).set({status: "done", result: {
      ok: true, status: "awaiting_code", message: "",
      data: { changeId: settings!.changeId, sentVia: "telegram:@owner", expiresAt, attemptsLeft: 5 },
    }}).where(eq(firewallCommand.id, command!.id));
    const awaiting = await getMeetings(org, owner, agent);
    assert.equal(awaiting.state, "awaiting_code");
    assert.equal(awaiting.sentVia, "telegram:@owner");
    assert.deepEqual(awaiting.code, {
      summary: "Enable guest Google Meet from your enrolled browser. Allow Bidi speech through codex, model gpt-realtime, for at most 30 minutes per call",
      expiresAt,
      attemptsLeft: 5,
    });
    // A wrong code: the answer carries no expiry, so it comes from the proposal; tries are unknown.
    await changeMeetings(org, owner, { vmId: agent, action: "confirm", code: "000000" });
    const confirmRow = await db.query.agentMeetings.findFirst({ where: eq(agentMeetings.vmId, agent) });
    assert.notEqual(confirmRow!.commandId, command!.id);
    await db.update(firewallCommand).set({status: "done", result: {
      ok: false, status: "invalid_code", message: "Invalid code",
    }}).where(eq(firewallCommand.id, confirmRow!.commandId!));
    const rejected = await getMeetings(org, owner, agent);
    assert.equal(rejected.state, "awaiting_code");
    assert.equal(rejected.confirmationRejected, true);
    assert.equal(rejected.code?.expiresAt, expiresAt);
    assert.equal(rejected.code?.attemptsLeft, null);
    await db
      .update(firewallCommand)
      .set({
        status: "done",
        result: {
          ok: true,
          status: "applied",
          message: "",
          data: { vmId: agent, revision: 1, policy },
        },
      })
      .where(eq(firewallCommand.id, confirmRow!.commandId!));
    const applied = await getMeetings(org, owner, agent);
    assert.equal(applied.code, null);
    assert.equal(applied.state, "applied");
    assert.equal(applied.confirmationRejected, false);
    assert.equal(applied.revision, 1);
    assert.deepEqual(applied.applied, policy);
    assert.equal(JSON.stringify(applied).includes("transcript:"), false);
    // A delivery failure carries approved metadata; a proposal failure does not.
    const latestCommand = async () => {
      const row = await db.query.agentMeetings.findFirst({ where: eq(agentMeetings.vmId, agent) });
      return (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row!.commandId!) }))!;
    };
    const failLatest = async (data?: Record<string, unknown>) => {
      const row = await latestCommand();
      await db.update(firewallCommand).set({status: "done", result: {ok:false,status:"failed",message:"test failure",...(data ? {data} : {})}}).where(eq(firewallCommand.id,row.id));
    };
    await changeMeetings(org, owner, {vmId:agent,action:"save",policy:DEFAULT_MEETING_POLICY});
    await failLatest();
    await changeMeetings(org, owner, {vmId:agent,action:"retry"});
    assert.equal((await latestCommand()).action,"meetings.propose");
    assert.deepEqual((await latestCommand()).payload.policy,DEFAULT_MEETING_POLICY);
    await failLatest({vmId:agent,revision:2,policy:DEFAULT_MEETING_POLICY});
    await changeMeetings(org, owner, {vmId:agent,action:"retry"});
    assert.equal((await latestCommand()).action,"meetings.push");
    // A recovered older policy must not be labelled as applying the requested policy.
    const recovery = await latestCommand();
    await db.update(firewallCommand).set({status:"done",result:{ok:true,status:"applied",message:"",data:{vmId:agent,revision:2,policy}}}).where(eq(firewallCommand.id,recovery.id));
    const recovered = await getMeetings(org,owner,agent);
    assert.equal(recovered.state,"out_of_sync");
    assert.deepEqual(recovered.applied,policy);
    assert.deepEqual(recovered.desired,DEFAULT_MEETING_POLICY);
    await changeMeetings(org,owner,{vmId:agent,action:"save",policy:DEFAULT_MEETING_POLICY});
    assert.equal((await latestCommand()).payload.revision,2);
    // The after-meeting switch travels only when the agent and its firewall both know it.
    const withFollowUp = { ...DEFAULT_MEETING_POLICY, enabled: true, followUp: { enabled: true } };
    assert.equal((await getMeetings(org, owner, agent)).followUpSupported, false);
    await assert.rejects(() => changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp }), /Update this agent and its firewall/);
    await db.update(vm).set({ software: { agent: null, release: null, openclaw: "2026.9.9", features: ["meeting_followup"] } }).where(eq(vm.id, agent));
    await assert.rejects(() => changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp }), /Update this agent and its firewall/);
    const firewallRow = await db.query.vm.findFirst({ where: eq(vm.id, firewall), columns: { access: true } });
    await db.update(vm).set({ access: { ...(firewallRow?.access ?? {}), meetingFollowUp: true } as never }).where(eq(vm.id, firewall));
    assert.equal((await getMeetings(org, owner, agent)).followUpSupported, true);
    await failLatest();
    await changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp });
    assert.deepEqual((await latestCommand()).payload.policy, withFollowUp);
    // Meeting instructions (console-v3 unit 11): only with an agent and firewall that take them, and
    // never in the command's stored payload; the console keeps them only while their change waits.
    const instructions = { text: "After each meeting:\n- Upload the notes to Notion.", version: "3f9a1c" };
    await failLatest();
    await assert.rejects(() => changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp, instructions }), /Update this agent and its firewall/);
    await db.update(vm).set({ software: { agent: null, release: null, openclaw: "2026.9.9", features: ["meeting_followup", "meeting_instructions"] } }).where(eq(vm.id, agent));
    await db.update(vm).set({ access: { ...(firewallRow?.access ?? {}), meetingFollowUp: true, meetingInstructions: true } as never }).where(eq(vm.id, firewall));
    assert.equal((await getMeetings(org, owner, agent)).instructions.supported, true);
    await changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp, instructions });
    const carrying = await latestCommand();
    assert.equal(carrying.action, "meetings.propose");
    assert.doesNotMatch(JSON.stringify(carrying.payload), /Notion/, "the text is not in the stored payload");
    assert.deepEqual(JSON.parse(decryptSecret(JSON.parse(carrying.payloadCiphertext!))), { instructions });
    assert.equal((await getMeetings(org, owner, agent)).instructions.pending, instructions.text);
    // The firewall sent a code: the change waits, and so do the instructions, in the code dialog's words.
    await db.update(firewallCommand).set({ status: "done", result: { ok: true, status: "awaiting_code", message: "", data: { changeId: carrying.payload.changeId, sentVia: "telegram:@owner" } } }).where(eq(firewallCommand.id, carrying.id));
    const waiting = await getMeetings(org, owner, agent);
    assert.equal(waiting.state, "awaiting_code");
    assert.equal(waiting.instructions.pending, instructions.text);
    assert.match(waiting.code!.summary, /^Confirm new meeting instructions for /);
    // The agent refused them (changed on it meanwhile): nothing applied, the reason shown, the text dropped.
    await changeMeetings(org, owner, { vmId: agent, action: "confirm", code: "123456" });
    await failLatest({ changeId: carrying.payload.changeId, instructions: "changed" });
    const refused = await getMeetings(org, owner, agent);
    assert.equal(refused.state, "failed");
    assert.equal(refused.instructions.failure, "changed");
    assert.equal(refused.instructions.pending, null);
    assert.equal((await db.query.agentMeetings.findFirst({ where: eq(agentMeetings.vmId, agent) }))!.pendingInstructions, null);
    await assert.rejects(() => changeMeetings(org, owner, { vmId: agent, action: "confirm", code: "1", instructions } as never), /Update this agent|CONFLICT|Conflict/);
    // A failure that did not reach the instructions (the firewall did not answer) keeps them, and
    // Retry proposes them again with the settings; members never see the text.
    await failLatest();
    await changeMeetings(org, owner, { vmId: agent, action: "save", policy: withFollowUp, instructions });
    await failLatest({ changeId: (await latestCommand()).payload.changeId });
    const kept = await getMeetings(org, owner, agent);
    assert.equal(kept.state, "failed");
    assert.equal(kept.instructions.failure, null);
    assert.equal(kept.instructions.pending, instructions.text);
    const seen = await getMeetings(org, { ...owner, memberRole: "member" }, agent);
    assert.equal(seen.instructions.pending, "");
    assert.deepEqual(seen.instructions.hidden, { exists: true });
    assert.doesNotMatch(JSON.stringify(seen), /Notion/);
    await changeMeetings(org, owner, { vmId: agent, action: "retry" });
    const again = await latestCommand();
    assert.equal(again.action, "meetings.propose");
    assert.deepEqual(JSON.parse(decryptSecret(JSON.parse(again.payloadCiphertext!))), { instructions });
    // Written, though the settings then did not reach the agent: the console drops its copy.
    await db.update(firewallCommand).set({ status: "done", result: { ok: false, status: "failed", message: "", data: { changeId: again.payload.changeId, instructionsWritten: true } } }).where(eq(firewallCommand.id, again.id));
    assert.equal((await getMeetings(org, owner, agent)).instructions.pending, null);
    console.log(
      "Meetings DB tests passed: role, org, size, pending settings, applied settings, metadata-only payload.",
    );
  } finally {
    await deleteThrowawayOrg(org);
    await deleteThrowawayOrg(foreign);
    await pool.end();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
