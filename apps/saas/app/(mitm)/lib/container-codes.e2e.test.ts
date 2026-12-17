/**
 * A container firewall's code (`container:123456`) in the stored answers: kept only from a Docker
 * firewall of a self-hosted console, and taken out once spent or expired (`firewall-commands.server.ts`).
 * Run: node scripts/run-tests.mjs db "app/(mitm)/lib/container-codes"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { CONTAINER_CODE_KEPT_MS, scrubSpentContainerCodes, settleFirewallResult, withoutForeignContainerCode } from "./firewall-commands.server";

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

async function main() {
  const ORG = await createThrowawayOrg("ctrcode");
  const ORG2 = await createThrowawayOrg("ctrcode2");
  const docker = cuid();
  const cloud = cuid();
  const base = { organizationId: ORG, status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", privateIp: "10.0.0.2" } as const;
  await db.insert(vm).values([
    { ...base, id: docker, name: `mitm-d-${docker.slice(0, 6)}`, provider: "docker" },
    { ...base, id: cloud, organizationId: ORG2, name: `mitm-c-${cloud.slice(0, 6)}`, provider: "hetzner" },
  ]);
  const awaiting = (sentVia: string) => ({ ok: true, status: "awaiting_code", message: "", data: { changeId: "chg", sentVia } });
  const sentViaOf = async (id: string) => (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id) }))?.result?.data?.sentVia;
  async function command(mitmVmId: string, action: string, changeId: string, createdAt = new Date()) {
    const id = cuid();
    await db.insert(firewallCommand).values({ id, organizationId: ORG, mitmVmId, action, payload: { changeId }, status: "sent", createdAt });
    return id;
  }

  const was = process.env.SELF_HOSTED;
  process.env.SELF_HOSTED = "true";
  try {
    await check("a Docker firewall of a self-hosted console keeps its code; any other firewall's is dropped", async () => {
      assert.equal((await withoutForeignContainerCode(docker, awaiting("container:424242"))).data?.sentVia, "container:424242");
      assert.equal((await withoutForeignContainerCode(cloud, awaiting("container:424242"))).data?.sentVia, "container");
      assert.equal((await withoutForeignContainerCode(cloud, awaiting("telegram:Marco"))).data?.sentVia, "telegram:Marco");
      process.env.SELF_HOSTED = "";
      assert.equal((await withoutForeignContainerCode(docker, awaiting("container:424242"))).data?.sentVia, "container", "the cloud never keeps one");
      process.env.SELF_HOSTED = "true";
    });

    await check("the code leaves the proposal once its change is settled, for any action", async () => {
      const propose = await command(docker, "llm.propose", "chg-llm");
      await settleFirewallResult(docker, { command_id: propose, ...awaiting("container:111111") });
      assert.equal(await sentViaOf(propose), "container:111111");
      const confirm = await command(docker, "llm.confirm", "chg-llm");
      // A wrong code is not the end: the code stays for Try again.
      const wrong = await settleFirewallResult(docker, { command_id: confirm, ok: false, status: "invalid_code", message: "", data: { attemptsLeft: 4 } });
      await scrubSpentContainerCodes(docker, wrong!);
      assert.equal(await sentViaOf(propose), "container:111111");
      const again = await command(docker, "llm.confirm", "chg-llm");
      const applied = await settleFirewallResult(docker, { command_id: again, ok: true, status: "applied", message: "", data: { sentVia: "container" } });
      await scrubSpentContainerCodes(docker, applied!);
      assert.equal(await sentViaOf(propose), "container");
    });

    await check("an expired code leaves whatever happened to its change", async () => {
      const old = await command(docker, "doctor.propose", "chg-old", new Date(Date.now() - CONTAINER_CODE_KEPT_MS - 60_000));
      await settleFirewallResult(docker, { command_id: old, ...awaiting("container:222222") });
      const fresh = await command(docker, "rules.propose", "chg-new");
      await settleFirewallResult(docker, { command_id: fresh, ...awaiting("container:333333") });
      await scrubSpentContainerCodes(docker, { action: "rules.read", payload: {}, result: { ok: true, status: "done", message: "" } });
      assert.equal(await sentViaOf(old), "container");
      assert.equal(await sentViaOf(fresh), "container:333333", "still waiting: kept");
    });
  } finally {
    process.env.SELF_HOSTED = was;
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(ORG2);
  }
  console.log(fails === 0 ? "\n🎉 container code tests passed" : `\n💥 ${fails} failed`);
  process.exit(fails);
}

void main();
