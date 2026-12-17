import { setRpcFixture } from "./rpc-fixture";
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { defineTool, TOOL_NAME } from "../define-tool";
import { consoleTools } from "../catalog";
import { billingRules } from "@/lib/billing/rules";
import { tools as authTools } from "@/app/(auth)/lib/auth.webmcp";
import { tools as onboardingTools } from "@/app/(auth)/lib/onboarding.webmcp";
import { changeResult, project } from "../tool-helpers";
import { registerTools } from "../register";
import type { ToolContext, WebMcpTool } from "../types";
const ctx: ToolContext = {
  memberRole: "owner",
  activeOrganizationId: "test-org",
  router: { refresh() {}, push() {} },
};
const payload = (result: Awaited<ReturnType<WebMcpTool["execute"]>>) =>
  JSON.parse(result.content[0].text);

test("catalog names, input schemas and consequential annotations", () => {
  const all = [...consoleTools(ctx), ...authTools(), ...onboardingTools(ctx)];
  assert.equal(new Set(all.map((tool) => tool.name)).size, all.length);
  for (const tool of all) {
    assert.match(tool.name, TOOL_NAME);
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.ok(JSON.stringify(tool.inputSchema), tool.name);
    if (
      /delete|remove|forget|restore|tear_down|create|resize|checkout|portal|change_plan|kill_switch_(engage|release)|change_confirm/.test(
        tool.name,
      )
    )
      assert.equal(tool.annotations.consequentialHint, true, tool.name);
  }
});
test("AI instructions: a read-only tool and a consequential one, for owners and admins only", () => {
  const byName = (role: ToolContext["memberRole"]) => new Map(consoleTools({ ...ctx, memberRole: role }).map((tool) => [tool.name, tool]));
  const admin = byName("admin");
  assert.equal(admin.get("egress_ai_instructions")?.annotations.readOnlyHint, true);
  assert.equal(admin.get("egress_update_ai_instructions")?.annotations.consequentialHint, true);
  assert.equal(admin.get("egress_update_ai_instructions")?.annotations.readOnlyHint, false);
  assert.ok(!byName("member").has("egress_ai_instructions"));
});
test("catalog permissions match Owner, Admin and Member", () => {
  const names = (role: ToolContext["memberRole"]) =>
    consoleTools({ ...ctx, memberRole: role }).map((tool) => tool.name);
  assert.ok(names("owner").includes("members_update_role"));
  assert.ok(names("owner").includes("firewall_tear_down"));
  assert.ok(!names("admin").includes("members_update_role"));
  assert.ok(!names("admin").includes("firewall_tear_down"));
  if (billingRules.enabled) assert.ok(names("admin").includes("billing_change_plan"));
  assert.ok(names("admin").includes("orgs_rename"));
  assert.deepEqual(
    names("member").sort(),
    [
      "activity_list",
      "ai_usage_get",
      "agent_disk_status",
      "agent_doing_now",
      "agent_health",
      "agent_last_actions",
      "agent_resource_history",
      "agent_resources",
      "agent_skills_get",
      "agent_stats",
      "agent_storage_get",
      "agent_template_get",
      "agent_timeline",
      "agent_tools_get",
      "agents_get",
      "agents_list",
      "agents_live",
      "agents_openclaw_doctor_status",
      "agents_page",
      "agents_placement",
      "agents_quota",
      "ai_false_alarms",
      "ai_finding",
      "ai_finding_session",
      "apps_disconnect",
      "apps_list_mine",
      "backups_key_requirement",
      "backups_list",
      "billing_monthly_bill",
      "brain_apps",
      "brain_get",
      "brain_overview",
      "brain_page",
      "console_navigate",
      "console_whoami",
      "kill_switch_status",
      "mac_devices_get",
      "meetings_get",
      "meetings_page",
      "notes_get",
      "notes_list",
      "orgs_list",
      "problems_email_settings",
      "problems_list",
      "profile_get",
      "profile_update",
      "requests_list",
      "requests_pending_summary",
      "skill_agents_get",
      "skill_builtin_get",
      "skill_get",
      "skills_for_new_agents",
      "skills_list",
      "support_access_get",
      "tailscale_get",
      "team_chat_get",
      "team_chat_overview",
      "team_chat_page",
      "template_check_get",
      "template_check_report_page",
      "templates_get",
      "templates_list",
      "templates_org_choices",
      "usage_this_month",
      "usage_today",
      "webhooks_list",
    ]
      // The billing tools are the cloud's (docs/plans/oss-fleet-seam.md).
      .filter((name) => billingRules.enabled || !name.startsWith("billing_"))
      .sort(),
  );
  // A member changes nothing of the organization's; only their own name and their own apps.
  for (const tool of consoleTools({ ...ctx, memberRole: "member" }))
    if (!["profile_update", "apps_disconnect"].includes(tool.name)) assert.equal(tool.annotations.readOnlyHint, true, tool.name);
});
test("validation precedes run; errors contain no input, stack or server messages", async () => {
  let called = false;
  const tool = defineTool({
    name: "test",
    title: "Test",
    description: "Test",
    input: z.object({ password: z.string().min(8) }),
    run() {
      called = true;
      throw Object.assign(new Error("secret-server-detail"), {
        code: "FORBIDDEN",
      });
    },
  });
  const invalid = await tool.execute({ password: "hidden" });
  assert.equal(invalid.isError, true);
  assert.equal(called, false);
  assert.ok(!invalid.content[0].text.includes("hidden"));
  const failed = await tool.execute({ password: "hidden-password" });
  assert.equal(payload(failed).code, "FORBIDDEN");
  assert.ok(!failed.content[0].text.includes("secret-server-detail"));
  assert.throws(() =>
    defineTool({
      name: "bad name",
      title: "Test",
      description: "Test",
      input: z.object({}),
      run() {},
    }),
  );
  const controller = new AbortController();
  controller.abort();
  called = false;
  assert.equal(
    payload(
      await tool.execute(
        { password: "valid-password" },
        { signal: controller.signal },
      ),
    ).code,
    "ABORTED",
  );
  assert.equal(called, false);
});
test("reserved slug uses the shared schema", async () => {
  const result = await consoleTools(ctx)
    .find((tool) => tool.name === "agents_create")!
    .execute({ name: "Test", slug: "mitm-x", template: "blank", channels: [] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /reserved/);
});
test("projections exclude secrets, hints, codes and unrecognized nested fields", () => {
  assert.deepEqual(
    changeResult({
      id: "change",
      status: "awaiting_code",
      sentVia: "dev:123456",
      secret: "sentinel",
      hint: "last4",
      login: { userCode: "123456" },
      error: "sentinel",
    }),
    { id: "change", status: "awaiting_code" },
  );
  assert.deepEqual(
    project(
      {
        connections: [
          {
            id: "c",
            name: "name",
            secret: "sentinel",
            nested: { id: "secret" },
          },
        ],
        secret: "sentinel",
      },
      "connections id name",
    ),
    { connections: [{ id: "c", name: "name" }] },
  );
});
test("RPC projections retain IDs and OAuth descriptors needed by subsequent tools", async () => {
  const previous = globalThis.fetch;
  const OriginalURL = globalThis.URL;
  globalThis.URL = class extends OriginalURL {
    constructor(input: string | URL, base?: string | URL) {
      super(input, base ?? "http://localhost");
    }
  };
  try {
    const cases = [
      [
        "egress_ai_settings",
        {},
        {
          settings: {
            enabled: true,
            credentialId: "ai-key",
            model: "model",
            dailyCallCap: 500,
            scanIntervalHours: 6,
            autoApprovePerHour: 1,
          },
          credentials: [{ id: "ai-key", secret: "sentinel" }],
          hasFirewall: true,
          lastScan: { status: "done", message: "sentinel" },
        },
        "ai-key",
      ],
      [
        "agentmail_status",
        {},
        {
          account: { id: "mail-account", status: "active", apiKey: "sentinel" },
          inboxes: [{ address: "agent@example.com", vmId: "agent" }],
          agents: [{ id: "agent" }],
          change: {
            id: "mail-change",
            status: "awaiting_code",
            sentVia: "sentinel",
          },
        },
        "mail-change",
      ],
      [
        "models_list_credentials",
        {},
        {
          providers: [
            {
              provider: "openai",
              credential: {
                id: "key-id",
                hint: "sentinel",
                secret: "sentinel",
              },
            },
          ],
        },
        "key-id",
      ],
      [
        "channels_list",
        {},
        {
          pairings: [
            {
              connectionId: "pairing-connection",
              senderId: "sender",
              code: "sentinel",
            },
          ],
        },
        "pairing-connection",
      ],
      [
        "integrations_setup",
        { service: "google" },
        {
          service: "google",
          auth: [
            {
              type: "oauth2",
              clientFields: [
                { key: "clientSecret", secret: true, inputType: "password" },
              ],
              authorizationOptions: [{ id: "scope-option", label: "Scope" }],
            },
          ],
        },
        "scope-option",
      ],
      [
        "egress_ai_instructions",
        {},
        {
          canManage: true,
          settings: { enabled: true, credentialId: "sentinel", model: "m", requestInstructions: "Only Slack.", reviewInstructions: null },
          questions: { request: "verdict (choice): ...", review: "risk (score): ..." },
          credentials: [{ id: "sentinel", hint: "sentinel" }],
        },
        "Only Slack\\.",
      ],
      [
        "egress_update_ai_instructions",
        { reviewInstructions: "Flag new hosts." },
        { settings: { requestInstructions: null, reviewInstructions: "Flag new hosts.", credentialId: "sentinel" } },
        "Flag new hosts\\.",
      ],
    ] as const;
    for (const [name, input, response, expected] of cases) {
      setRpcFixture(response);
      const result = await consoleTools(ctx)
        .find((tool) => tool.name === name)!
        .execute(input);
      assert.equal(result.isError, undefined, result.content[0].text);
      assert.match(result.content[0].text, new RegExp(expected));
      assert.ok(!result.content[0].text.includes("sentinel"));
    }
  } finally {
    globalThis.fetch = previous;
    globalThis.URL = OriginalURL;
  }
});
test("registration prefers document, supports legacy/absent APIs and owns its abort cleanup", async () => {
  const docDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const navDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const registered = new Map<string, WebMcpTool>();
  let legacyCalls = 0;
  const api = {
    async getTools() {
      return [...registered.values()];
    },
    async registerTool(tool: WebMcpTool, { signal }: { signal: AbortSignal }) {
      registered.set(tool.name, tool);
      signal.addEventListener(
        "abort",
        () => {
          if (registered.get(tool.name) === tool) registered.delete(tool.name);
        },
        { once: true },
      );
    },
  };
  try {
    Object.defineProperty(globalThis, "document", {
      value: {},
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {},
      configurable: true,
    });
    const controller = new AbortController();
    await registerTools(authTools(), controller.signal);
    assert.equal(registered.size, 0);
    Object.defineProperty(globalThis, "document", {
      value: { modelContext: api },
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        modelContext: {
          registerTool() {
            legacyCalls++;
          },
        },
      },
      configurable: true,
    });
    await registerTools(authTools(), controller.signal);
    assert.equal(registered.size, 6);
    assert.equal(legacyCalls, 0);
    const next = new AbortController();
    await registerTools(authTools(), next.signal);
    controller.abort();
    assert.equal(registered.size, 6);
    next.abort();
    assert.equal(registered.size, 0);
    Object.defineProperty(globalThis, "document", {
      value: {},
      configurable: true,
    });
    await registerTools(authTools(), new AbortController().signal);
    assert.equal(legacyCalls, 6);
  } finally {
    if (docDescriptor)
      Object.defineProperty(globalThis, "document", docDescriptor);
    else Reflect.deleteProperty(globalThis, "document");
    if (navDescriptor)
      Object.defineProperty(globalThis, "navigator", navDescriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("replacement waits for delayed native removal after abort", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  const live = new Map<string, WebMcpTool>();
  const api = {
    async getTools() {
      return [...live.values()];
    },
    async registerTool(tool: WebMcpTool, { signal }: { signal: AbortSignal }) {
      assert.ok(
        !live.has(tool.name),
        "cannot replace before native removal completes",
      );
      live.set(tool.name, tool);
      signal.addEventListener(
        "abort",
        () =>
          setTimeout(() => {
            if (live.get(tool.name) === tool) live.delete(tool.name);
          }, 30),
        { once: true },
      );
    },
  };
  Object.defineProperty(globalThis, "document", {
    value: { modelContext: api },
    configurable: true,
  });
  try {
    const first = new AbortController();
    await registerTools(authTools(), first.signal);
    first.abort();
    const next = new AbortController();
    await registerTools(authTools(), next.signal);
    assert.equal(live.size, 6);
    next.abort();
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

/**
 * Browser-only tools: they use the window, the router or a REST route, so they cannot run on the
 * MCP server (docs/plans/mcp-parity.md). Each one is here with its reason; a new one fails until it
 * is, and so does a shared catalog tool that never reaches the browser.
 */
const BROWSER_ONLY: Record<string, string> = {
  console_navigate: "moves the console page",
  console_whoami: "the hosted server has its own, from the connection",
  billing_preview_plan_change: "a server action of the billing page; moves with the billing PR",
  billing_change_plan: "a server action, and paying belongs in the console",
  billing_open_checkout: "opens Stripe Checkout in the page",
  billing_open_portal: "opens the Stripe portal in the page",
};

test("parity: every console tool is a shared catalog tool or browser-only with a reason", async () => {
  const { catalog } = await import("@/lib/tools/catalog");
  const shared = new Set(catalog.map((tool) => tool.name));
  const browser = consoleTools(ctx).filter((tool) => !shared.has(tool.name)).map((tool) => tool.name).sort();
  const expected = Object.keys(BROWSER_ONLY).filter((name) => billingRules.enabled || !name.startsWith("billing_"));
  assert.deepEqual(browser, expected.sort(), "add the tool to the catalog, or to BROWSER_ONLY with the reason");
  const inBrowser = new Set(consoleTools(ctx).map((tool) => tool.name));
  const missing = catalog.filter((tool) => tool.surfaces.includes("webmcp") && !inBrowser.has(tool.name)).map((tool) => tool.name);
  assert.deepEqual(missing, [], "shared catalog tools that never reach the console page");
});
