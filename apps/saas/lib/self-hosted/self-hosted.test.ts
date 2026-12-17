/**
 * A self-hosted console's first run and what it turns off (docs/features/self-hosted.md), without a
 * database: the setup token, how email goes out, the words and switches the pages read, and that
 * none of it changes the cloud. Runs in the open build too (`pnpm test:public`).
 *
 * The first run itself, on an empty database, is `first-run.e2e.test.ts`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { emailGoesToLog, emailSettingsWarning, emailTransport, mailFrom, smtpOptions } from "@/lib/email";
import { invitationKey, invitationKeyMatches, invitationLink } from "../invitation-key.server";
import { clearSetupToken, hasSetupToken, issueSetupToken, setupTokenMatches } from "./setup-token.server";
import { invitationSentLine } from "@/app/(user)/lib/invitation-words";
import { memorySearchLine } from "@/app/(llm)/lib/llm.schema";
import { pageHelpFor, stepsForRole } from "@/app/(tour)/lib/page-help-steps";
import { gatewayKeysConfigured } from "@/app/(llm)/lib/ai-gateway-keys.server";
import { consoleSetupMissing } from "@/app/(agents)/lib/console-setup.server";
import { LINK_IN_LOG_MESSAGE } from "./words";

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const keys = ["SMTP_REQUIRE_TLS", "BETTER_AUTH_SECRET", "AUTH_SECRET", "SELF_HOSTED", "SELF_HOSTED_DEV", "VERCEL_ENV", "SIMULATE_EMAIL", "SMTP_URL", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP_SECURE", "RESEND_API_KEY", "MAIL_FROM", "AI_GATEWAY_ADMIN_TOKEN", "AI_GATEWAY_TEAM_ID", "VM_CALLBACK_BASE_URL", "NEXT_PUBLIC_APP_URL", "ACME_EMAIL", "HCLOUD_NO_ACCESS_SSH_KEY", "VM_PROXY_IP", "HCLOUD_FIREWALL_ID"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)));
  try {
    run();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("the setup token: only the newest works, compared whole, and gone after setup", () => {
  const lines: string[] = [];
  const first = issueSetupToken((l) => lines.push(l));
  assert.ok(hasSetupToken());
  assert.match(lines[0], /^\[setup\] .*\/setup.*: [A-Za-z0-9_-]{20,}$/, "the log line says where to go and carries the token");
  assert.equal(setupTokenMatches(first), true);
  assert.equal(setupTokenMatches(` ${first}\n`), true, "a pasted token with spaces around it still works");
  assert.equal(setupTokenMatches(first.slice(0, -1)), false);
  assert.equal(setupTokenMatches(""), false);

  const second = issueSetupToken(() => undefined);
  assert.notEqual(first, second);
  assert.equal(setupTokenMatches(first), false, "a restart prints a new one and the old one stops working");
  assert.equal(setupTokenMatches(second), true);

  clearSetupToken();
  assert.equal(hasSetupToken(), false);
  assert.equal(setupTokenMatches(second), false);
});

test("email in the cloud: Resend or simulated, whatever SMTP settings are lying around", () => {
  withEnv({ SMTP_URL: "smtp://mail.example.com", MAIL_FROM: "Ops <ops@example.com>" }, () => {
    assert.equal(emailTransport(), "resend");
    assert.equal(emailGoesToLog(), false);
    assert.equal(mailFrom(), "ControlClaw <noreply@controlclaw.com>");
  });
  withEnv({ SIMULATE_EMAIL: "true" }, () => assert.equal(emailTransport(), "simulated"));
  // Vercel production is never self-hosted, so never SMTP.
  withEnv({ VERCEL_ENV: "production", SELF_HOSTED: "true", SMTP_HOST: "mail.example.com" }, () => assert.equal(emailTransport(), "resend"));
});

test("email on a self-hosted console: SMTP first, then Resend, then the log", () => {
  const from = { MAIL_FROM: "Acme <agents@acme.test>" };
  withEnv({ SELF_HOSTED: "true", ...from, SMTP_URL: "smtps://u%40x:p%2Fw@mail.example.com:465", RESEND_API_KEY: "re_x" }, () => {
    assert.equal(emailTransport(), "smtp");
    assert.deepEqual(smtpOptions(), { host: "mail.example.com", port: 465, secure: true, requireTLS: false, auth: { user: "u@x", pass: "p/w" } });
  });
  withEnv({ SELF_HOSTED: "true", ...from, SMTP_URL: "smtp://mail.example.com" }, () => {
    assert.deepEqual(smtpOptions(), { host: "mail.example.com", port: 587, secure: false, requireTLS: true }, "STARTTLS is required, not just tried");
  });
  withEnv({ SELF_HOSTED: "true", ...from, SMTP_HOST: "mail.example.com", SMTP_USER: "me", SMTP_PASSWORD: "pw" }, () => {
    assert.equal(emailTransport(), "smtp");
    assert.deepEqual(smtpOptions(), { host: "mail.example.com", port: 587, secure: false, requireTLS: true, auth: { user: "me", pass: "pw" } });
  });
  withEnv({ SELF_HOSTED: "true", SMTP_HOST: "mail.example.com", SMTP_PORT: "465" }, () => {
    assert.deepEqual(smtpOptions(), { host: "mail.example.com", port: 465, secure: true, requireTLS: false });
  });
  withEnv({ SELF_HOSTED: "true", SMTP_URL: "smtp://127.0.0.1:1025", SMTP_REQUIRE_TLS: "false" }, () => {
    assert.equal(smtpOptions().requireTLS, false, "a local catcher with no TLS, on request");
  });
  withEnv({ SELF_HOSTED: "true", ...from, RESEND_API_KEY: "re_x" }, () => assert.equal(emailTransport(), "resend"));
  withEnv({ SELF_HOSTED: "true" }, () => {
    assert.equal(emailTransport(), "none");
    assert.equal(emailGoesToLog(), true);
    assert.equal(emailSettingsWarning(), null);
  });
  // SMTP or Resend with no sender would fail every send: it counts as no email, and the start says why.
  withEnv({ SELF_HOSTED: "true", SMTP_URL: "smtp://mail.example.com" }, () => {
    assert.equal(emailTransport(), "none");
    assert.equal(emailGoesToLog(), true);
    assert.match(emailSettingsWarning() ?? "", /MAIL_FROM/);
  });
  withEnv({ SELF_HOSTED: "true", RESEND_API_KEY: "re_x" }, () => assert.equal(emailTransport(), "none"));
  withEnv({ SMTP_URL: "smtp://mail.example.com" }, () => assert.equal(emailSettingsWarning(), null, "never in the cloud"));
  withEnv({ SELF_HOSTED: "true", MAIL_FROM: "Acme <agents@acme.test>" }, () => assert.equal(mailFrom(), "Acme <agents@acme.test>"));
  withEnv({ SELF_HOSTED: "true", SMTP_HOST: "mail.acme.test", SMTP_USER: "agents@acme.test" }, () => assert.equal(mailFrom(), "agents@acme.test"));
  // Never ours: the owner's server or Resend account would refuse it. `sendEmail` refuses instead.
  withEnv({ SELF_HOSTED: "true", RESEND_API_KEY: "re_x" }, () => assert.equal(mailFrom(), null));
  withEnv({ SELF_HOSTED: "true", SMTP_HOST: "mail.acme.test", SMTP_USER: "agents" }, () => assert.equal(mailFrom(), null));
});

test("an invitation with no email set up says the link is in the log", () => {
  assert.equal(invitationSentLine("a@example.com", "email"), "Invitation sent to a@example.com");
  assert.equal(invitationSentLine("a@example.com", "email", { again: true }), "Invitation sent again to a@example.com");
  const line = invitationSentLine("a@example.com", "log");
  assert.ok(line.includes(LINK_IN_LOG_MESSAGE));
  assert.doesNotMatch(line, /sent to/);
});

test("included AI is off on a self-hosted console, even with gateway keys set", () => {
  const keys = { AI_GATEWAY_ADMIN_TOKEN: "t", AI_GATEWAY_TEAM_ID: "team" };
  withEnv(keys, () => assert.equal(gatewayKeysConfigured(), true));
  withEnv({ ...keys, SELF_HOSTED: "true" }, () => assert.equal(gatewayKeysConfigured(), false));
  assert.doesNotMatch(memorySearchLine("keyword-own-key"), /included/i);
  assert.match(memorySearchLine("keyword"), /included/, "the cloud's line is unchanged");
});

test("the Included AI page help step is left out on a self-hosted console only", () => {
  const help = pageHelpFor("/settings/ai-models");
  assert.ok(help);
  const ids = (selfHosted: boolean) => stepsForRole(help, "owner", null, { selfHosted }).map((s) => s.id);
  assert.ok(ids(false).includes("included"));
  assert.ok(!ids(true).includes("included"));
  assert.deepEqual(ids(true), ids(false).filter((id) => id !== "included"));
});

test("a self-hosted console missing a create setting says which one before Create; the cloud never does", () => {
  withEnv({}, () => assert.equal(consoleSetupMissing(), null));
  withEnv({ SELF_HOSTED: "true" }, () => assert.match(consoleSetupMissing() ?? "", /VM_CALLBACK_BASE_URL/));
  withEnv({ SELF_HOSTED: "true", VM_CALLBACK_BASE_URL: "https://console.example.com" }, () => assert.match(consoleSetupMissing() ?? "", /ACME_EMAIL/));
  withEnv({ SELF_HOSTED: "true", VM_CALLBACK_BASE_URL: "https://console.example.com", ACME_EMAIL: "ops@example.com" }, () =>
    assert.match(consoleSetupMissing() ?? "", /VM_PROXY_IP/),
  );
  // The inert SSH key is no longer a setting: the console makes it on first use (own-cloud-key phase 2).
  withEnv({ SELF_HOSTED: "true", VM_CALLBACK_BASE_URL: "https://console.example.com", ACME_EMAIL: "ops@example.com", VM_PROXY_IP: "203.0.113.10" }, () =>
    assert.equal(consoleSetupMissing(), null),
  );
});

test("an invitation's key: only in the link, tied to the invitation and its address, unknown without the secret", () => {
  withEnv({ BETTER_AUTH_SECRET: "s1" }, () => {
    const key = invitationKey("inv1", "A@Example.test")!;
    assert.ok(key.length >= 40);
    assert.equal(invitationKey("inv1", "a@example.test"), key, "the address is compared lower-cased");
    assert.equal(invitationKeyMatches("inv1", "a@example.test", key), true);
    assert.equal(invitationKeyMatches("inv2", "a@example.test", key), false, "another invitation");
    assert.equal(invitationKeyMatches("inv1", "b@example.test", key), false, "another address");
    assert.equal(invitationKeyMatches("inv1", "a@example.test", "inv1"), false, "the id is not the key");
    assert.equal(invitationKeyMatches("inv1", "a@example.test", null), false);
    assert.equal(invitationLink("https://c.example", "inv1", "a@example.test"), `https://c.example/invite/inv1#key=${key}`);
  });
  withEnv({ BETTER_AUTH_SECRET: "s2" }, () => assert.notEqual(invitationKey("inv1", "a@example.test"), withSecret("s1")));
  withEnv({}, () => {
    assert.equal(invitationKey("inv1", "a@example.test"), null);
    assert.equal(invitationKeyMatches("inv1", "a@example.test", "anything"), false);
  });
});

function withSecret(secret: string): string | null {
  const saved = process.env.BETTER_AUTH_SECRET;
  process.env.BETTER_AUTH_SECRET = secret;
  try {
    return invitationKey("inv1", "a@example.test");
  } finally {
    if (saved === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = saved;
  }
}
