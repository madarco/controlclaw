import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handleAnsiblePush } from "./ansible-push.server";

const secret = "test-webhook-secret";
const sha = "a".repeat(40);
const payload = { repository: { full_name: "madarco/controlclaw-ansible" }, ref: "refs/heads/main", after: sha };
const sent: unknown[] = [];
const send = async (data: unknown) => { sent.push(data); };
function request(data: unknown = payload, kind = "push", signature: "valid" | "bad" | "missing" = "valid") {
  const body = typeof data === "string" ? data : JSON.stringify(data);
  const headers: Record<string, string> = { "x-github-event": kind };
  if (signature !== "missing") headers["x-hub-signature-256"] = `sha256=${signature === "valid" ? createHmac("sha256", secret).update(body).digest("hex") : "0".repeat(64)}`;
  return new Request("https://example.test/api/webhooks/ansible-push", { method: "POST", body, headers });
}
async function main() {
  assert.equal((await handleAnsiblePush(request(), send, secret)).status, 202);
  assert.deepEqual(sent.pop(), { branch: "main", sha });
  assert.equal((await handleAnsiblePush(request({ ...payload, ref: "refs/heads/next" }), send, secret)).status, 202);
  assert.deepEqual(sent.pop(), { branch: "next", sha });
  for (const signature of ["bad", "missing"] as const) assert.equal((await handleAnsiblePush(request(payload, "push", signature), send, secret)).status, 401);
  assert.equal((await handleAnsiblePush(request({}, "ping"), send, secret)).status, 200);
  assert.equal((await handleAnsiblePush(request({}, "ping", "missing"), send, secret)).status, 401);
  assert.equal((await handleAnsiblePush(request(), send, "")).status, 503);
  for (const ignored of [
    { ...payload, repository: { full_name: "attacker/controlclaw-ansible" } },
    { ...payload, ref: "refs/heads/dev" }, { ...payload, deleted: true },
  ]) assert.equal((await handleAnsiblePush(request(ignored), send, secret)).status, 200);
  assert.equal((await handleAnsiblePush(request("{"), send, secret)).status, 400);
  assert.equal((await handleAnsiblePush(request(null), send, secret)).status, 400);
  assert.equal((await handleAnsiblePush(request({ ...payload, after: "0".repeat(40) }), send, secret)).status, 400);
  assert.equal((await handleAnsiblePush(request(payload, "issues"), send, secret)).status, 200);
  assert.deepEqual(sent, []);
  await assert.rejects(() => handleAnsiblePush(request(), async () => { throw new Error("Inngest unavailable"); }, secret), /Inngest unavailable/);
  console.log("Ansible webhook: signature, repository, branches, ping, malformed input and delivery failure passed");
}
void main();
