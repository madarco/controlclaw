/**
 * Auto approve rules on a firewall that keeps them (docs/features/security-rules.md#auto-approve-rules):
 * how a change's command row reads, Always allow over MCP on both paths, and the code tool's area.
 * No database, no firewall.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { changeStatusOf } from "./auto-approve-rules.server";
import type { FirewallCommandStatus } from "@/lib/db/schema/vm";
import { tools as requestTools } from "@/app/(requests)/lib/requests.tools";
import { tools as confirmTools } from "@/lib/tools/confirm.tools";

const opts = { memberRole: "owner" as const, organizationId: "o" };
const at = new Date("2026-11-11T10:00:00Z");

test("a change's command row, as the code panel reads it", () => {
  const row = (status: FirewallCommandStatus, result: Record<string, unknown> | null, createdAt = at) => ({ id: "cmd1", status, result: result as never, createdAt });
  assert.deepEqual(changeStatusOf(row("queued", null), at), { changeId: "cmd1", status: "queued", ok: null, message: null, attemptsLeft: null, sentVia: null, snapshot: null });
  const waiting = changeStatusOf(row("done", { ok: true, status: "awaiting_code", data: { changeId: "c", sentVia: "dev:424242", attemptsLeft: 5 } }), at);
  assert.deepEqual([waiting.status, waiting.sentVia, waiting.attemptsLeft], ["awaiting_code", "dev", 5]);
  const applied = changeStatusOf(row("done", { ok: true, status: "applied", data: { rules: [{ id: "r1", name: "n", kinds: [], effect: "ask", enabled: true }] } }), at);
  assert.equal(applied.snapshot?.rules[0]?.id, "r1");
  // Nobody answered for long enough: expired.
  assert.equal(changeStatusOf(row("sent", null, new Date(at.getTime() - 3_600_000)), at).status, "expired");
});

const always = requestTools.find((t) => t.name === "requests_approve_always")!;

/** A console client where the firewall keeps the rules: Always allow goes to it first. */
function client(onFirewall: boolean, firewallSays: string) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      requests: {
        approveAlways: async () => {
          calls.push("approveAlways");
          if (onFirewall) throw new Error("Your firewall keeps the Auto approve rules: Always allow needs its code. Reload the page.");
          return { id: "p1", status: "approved" };
        },
        alwaysAllowRule: async () => (calls.push("alwaysAllowRule"), { changeId: "cmd1" }),
        resolvePermissionRequest: async (i: { decision: string }) => (calls.push(`resolve:${i.decision}`), { id: "p1", status: "approved" }),
      },
      autoApprove: { status: async () => ({ status: firewallSays, ok: firewallSays === "failed" ? false : true, message: firewallSays === "failed" ? "no" : null, sentVia: "Telegram" }) },
    } as never,
  };
}

test("Always allow over MCP: the table's way where ControlClaw keeps the rules", async () => {
  const c = client(false, "applied");
  assert.deepEqual(await always.call(c.client, { id: "p1" } as never, opts), { id: "p1", status: "approved" });
  assert.deepEqual(c.calls, ["approveAlways"]);
});

test("Always allow over MCP on a firewall that keeps the rules: the rule first, then the approval", async () => {
  const applied = client(true, "applied");
  await always.call(applied.client, { id: "p1" } as never, opts);
  assert.deepEqual(applied.calls, ["approveAlways", "alwaysAllowRule", "resolve:approved"]);
  // Waiting for the code: the request stays waiting, and the change is said.
  const waiting = client(true, "awaiting_code");
  assert.deepEqual(await always.call(waiting.client, { id: "p1" } as never, opts), { changeId: "cmd1", status: "awaiting_code", sentVia: "Telegram" });
  assert.deepEqual(waiting.calls, ["approveAlways", "alwaysAllowRule"]);
  await assert.rejects(always.call(client(true, "failed").client, { id: "p1" } as never, opts), /no/);
});

test("the code for an Auto approve change goes to its own procedures", async () => {
  const confirm = confirmTools.find((t) => t.name === "change_confirm")!;
  let got: unknown = null;
  const c = { autoApprove: { confirm: async (i: unknown) => ((got = i), { changeId: "cmd2" }) } } as never;
  await confirm.call(c, confirm.input.parse({ area: "auto", changeId: "cmd1", code: "424242" }) as never, opts);
  assert.deepEqual(got, { changeId: "cmd1", code: "424242" });
});
