/**
 * Production means production (docs/plans/own-cloud-key.md §1.3, phase 1).
 *
 * Pins, for every dev switch, that the cloud answers exactly as it did when the test was
 * `VERCEL_ENV === "production"`, and that a self-hosted console (no `VERCEL_ENV`) refuses the same
 * switches unless it is a dev one. Also the callback URL, the agent domain, the console's site, the
 * ACME email and the cloud-only cron jobs.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/self-hosted.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isProductionDeployment, isSelfHosted, isSelfHostedDev } from "@/lib/runtime-env";
import { agentSshDebug, operatorSshKeys } from "./hetzner";
import { agentSecuredDefault, devSecuredSource, mitmProvisioningEnabled, resolveAnsibleSource } from "./provisioning";
import { diskEncryptionEnabled, pairingOpts } from "./disk-encryption";
import { assertCreatePrerequisites } from "./create-preflight";
import { ansibleUpdateAllowUnverified, DEFAULT_ANSIBLE_REPO } from "./ansible-source";
import { BASE_IMAGE_CANDIDATE_LABEL, BASE_IMAGE_LABEL, baseImageLabel } from "./base-image";
import { poolPaymentEligible, readyPoolEnvironment } from "./ready-pool";
import { consoleCallbackUrl } from "./callback-url";
import { acmeEmailVars } from "./provisioning-vars";
import { ProvisioningError } from "./provisioning-error";
import { agentDomainSuffix, consoleSite, defaultDomainSuffix, LEGACY_DOMAIN_SUFFIX, sharesConsoleSite } from "@/app/(agents)/lib/agent-domain";
import { CRON_JOBS, CRON_JOB_NAMES } from "@/app/(cron)/lib/jobs";

type Env = Record<string, string | undefined>;

/** Every variable any case below sets, cleared for each case so a developer's `.env` cannot leak in. */
const TOUCHED = [
  "VERCEL_ENV", "SELF_HOSTED", "SELF_HOSTED_DEV", "HCLOUD_SSH_KEYS", "HCLOUD_NO_ACCESS_SSH_KEY", "AGENT_SSH_DEBUG",
  "ALLOW_UNSECURED_AGENTS", "DEV_SECURED_ANSIBLE_BRANCH", "DEV_SECURED_ANSIBLE_REPO", "DEV_ANSIBLE_REPO_URL",
  "DEV_ANSIBLE_BRANCH", "USE_CANDIDATE_BASE_IMAGE", "ANSIBLE_UPDATE_ALLOW_UNVERIFIED", "READY_POOL_ENVIRONMENT",
  "ONBOARDING_SKIP_PAYMENT", "VM_CALLBACK_BASE_URL", "NEXT_PUBLIC_APP_URL", "BETTER_AUTH_URL", "VM_DOMAIN_SUFFIX",
  "NEXT_PUBLIC_VM_DOMAIN_SUFFIX", "CONSOLE_SITE", "ACME_EMAIL", "ENABLE_MITM_PROVISIONING", "ENABLE_DISK_ENCRYPTION", "VM_PROXY_IP", "HCLOUD_FIREWALL_ID",
];

function withEnv<T>(env: Env, fn: () => T): T {
  const prev = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
  for (const k of TOUCHED) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  const quiet = { error: console.error, warn: console.warn };
  console.error = () => {};
  console.warn = () => {};
  try {
    return fn();
  } finally {
    Object.assign(console, quiet);
    for (const k of TOUCHED) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

/** The deployments every switch is checked in, and whether it refuses the dev switches there. */
const DEPLOYMENTS: Array<{ name: string; env: Env; refuses: boolean }> = [
  { name: "cloud production", env: { VERCEL_ENV: "production" }, refuses: true },
  // A stray SELF_HOSTED on Vercel production must change nothing.
  { name: "cloud production with stray self-hosted vars", env: { VERCEL_ENV: "production", SELF_HOSTED: "true", SELF_HOSTED_DEV: "true" }, refuses: true },
  { name: "cloud preview", env: { VERCEL_ENV: "preview" }, refuses: false },
  { name: "local dev", env: {}, refuses: false },
  { name: "self-hosted", env: { SELF_HOSTED: "true" }, refuses: true },
  { name: "self-hosted dev", env: { SELF_HOSTED: "true", SELF_HOSTED_DEV: "true" }, refuses: false },
  // SELF_HOSTED_DEV alone is nothing: not self-hosted, so a plain dev machine.
  { name: "dev flag without self-hosted", env: { SELF_HOSTED_DEV: "true" }, refuses: false },
];

/** Each dev switch: what it answers when refused, and when honoured. */
const SWITCHES: Array<{ name: string; env: Env; read: () => unknown; refused: unknown; honoured: unknown }> = [
  {
    name: "HCLOUD_SSH_KEYS (and the inert key)",
    env: { HCLOUD_SSH_KEYS: "dev-key", HCLOUD_NO_ACCESS_SSH_KEY: "inert" },
    read: () => operatorSshKeys(),
    refused: ["inert"],
    honoured: ["dev-key"],
  },
  { name: "AGENT_SSH_DEBUG", env: { AGENT_SSH_DEBUG: "true" }, read: () => agentSshDebug(), refused: false, honoured: true },
  { name: "ALLOW_UNSECURED_AGENTS", env: { ALLOW_UNSECURED_AGENTS: "true" }, read: () => agentSecuredDefault(), refused: true, honoured: false },
  {
    name: "DEV_SECURED_ANSIBLE_BRANCH",
    env: { DEV_SECURED_ANSIBLE_BRANCH: "feat-x" },
    read: () => devSecuredSource(),
    refused: null,
    honoured: { repoUrl: DEFAULT_ANSIBLE_REPO, branch: "feat-x" },
  },
  {
    name: "DEV_ANSIBLE_REPO_URL / DEV_ANSIBLE_BRANCH",
    env: { DEV_ANSIBLE_REPO_URL: "https://example.com/r.git", DEV_ANSIBLE_BRANCH: "b" },
    read: () => resolveAnsibleSource({ secured: false }),
    refused: {},
    honoured: { repoUrl: "https://example.com/r.git", branch: "b" },
  },
  { name: "USE_CANDIDATE_BASE_IMAGE", env: { USE_CANDIDATE_BASE_IMAGE: "true" }, read: () => baseImageLabel(), refused: BASE_IMAGE_LABEL, honoured: BASE_IMAGE_CANDIDATE_LABEL },
  {
    name: "ONBOARDING_SKIP_PAYMENT",
    env: { ONBOARDING_SKIP_PAYMENT: "true" },
    read: () => poolPaymentEligible("paid", false, process.env),
    refused: false,
    honoured: true,
  },
];

for (const d of DEPLOYMENTS) {
  test(`isProductionDeployment: ${d.name}`, () => {
    withEnv(d.env, () => assert.equal(isProductionDeployment(), d.refuses));
  });
  for (const s of SWITCHES) {
    test(`${s.name}: ${d.refuses ? "refused" : "honoured"} on ${d.name}`, () => {
      withEnv({ ...d.env, ...s.env }, () => assert.deepEqual(s.read(), d.refuses ? s.refused : s.honoured));
    });
  }
}

test("isSelfHosted / isSelfHostedDev", () => {
  withEnv({ SELF_HOSTED: "true" }, () => assert.deepEqual([isSelfHosted(), isSelfHostedDev()], [true, false]));
  withEnv({ SELF_HOSTED: "true", SELF_HOSTED_DEV: "true" }, () => assert.deepEqual([isSelfHosted(), isSelfHostedDev()], [true, true]));
  withEnv({ VERCEL_ENV: "production", SELF_HOSTED: "true", SELF_HOSTED_DEV: "true" }, () => assert.deepEqual([isSelfHosted(), isSelfHostedDev()], [false, false]));
  withEnv({ SELF_HOSTED: "1" }, () => assert.equal(isSelfHosted(), false));
});

test("ANSIBLE_UPDATE_ALLOW_UNVERIFIED: unchanged in the cloud, production included; ignored self-hosted", () => {
  const on = { ANSIBLE_UPDATE_ALLOW_UNVERIFIED: "true" };
  withEnv({ VERCEL_ENV: "production", ...on }, () => assert.equal(ansibleUpdateAllowUnverified(), true));
  withEnv({ VERCEL_ENV: "preview", ...on }, () => assert.equal(ansibleUpdateAllowUnverified(), true));
  withEnv({ ...on }, () => assert.equal(ansibleUpdateAllowUnverified(), true));
  withEnv({ SELF_HOSTED: "true", ...on }, () => assert.equal(ansibleUpdateAllowUnverified(), false));
  withEnv({ SELF_HOSTED: "true", SELF_HOSTED_DEV: "true", ...on }, () => assert.equal(ansibleUpdateAllowUnverified(), true));
  withEnv({ VERCEL_ENV: "production" }, () => assert.equal(ansibleUpdateAllowUnverified(), false));
});

test("ready pool: production stays production; self-hosted has none", () => {
  withEnv({ VERCEL_ENV: "production" }, () => assert.equal(readyPoolEnvironment(process.env), "production"));
  withEnv({ VERCEL_ENV: "production", SELF_HOSTED: "true" }, () => assert.equal(readyPoolEnvironment(process.env), "production"));
  withEnv({ READY_POOL_ENVIRONMENT: "dev-x" }, () => assert.equal(readyPoolEnvironment(process.env), "dev-x"));
  withEnv({ SELF_HOSTED: "true", READY_POOL_ENVIRONMENT: "dev-x" }, () => assert.equal(readyPoolEnvironment(process.env), null));
  withEnv({ SELF_HOSTED: "true", SELF_HOSTED_DEV: "true", READY_POOL_ENVIRONMENT: "dev-x" }, () => assert.equal(readyPoolEnvironment(process.env), null));
});

test("callback URL: the cloud's chain is unchanged", () => {
  withEnv({}, () => assert.equal(consoleCallbackUrl(), "https://controlclaw.com"));
  withEnv({ VERCEL_ENV: "production" }, () => assert.equal(consoleCallbackUrl(), "https://controlclaw.com"));
  withEnv({ NEXT_PUBLIC_APP_URL: "https://app.example" }, () => assert.equal(consoleCallbackUrl(), "https://app.example"));
  withEnv({ NEXT_PUBLIC_APP_URL: "https://app.example", VM_CALLBACK_BASE_URL: "https://tunnel.example" }, () =>
    assert.equal(consoleCallbackUrl(), "https://tunnel.example"),
  );
  // `??`, as before: an empty value is kept, not skipped.
  withEnv({ VM_CALLBACK_BASE_URL: "", NEXT_PUBLIC_APP_URL: "https://app.example" }, () => assert.equal(consoleCallbackUrl(), ""));
  // Plain http is fine for local dev, as before.
  withEnv({ VM_CALLBACK_BASE_URL: "http://localhost:3000" }, () => assert.equal(consoleCallbackUrl(), "http://localhost:3000"));
});

test("callback URL: self-hosted never falls back to our domain", () => {
  const sh = { SELF_HOSTED: "true" };
  withEnv(sh, () => assert.throws(() => consoleCallbackUrl(), (e) => e instanceof ProvisioningError && /VM_CALLBACK_BASE_URL/.test(e.message)));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "  " }, () => assert.throws(() => consoleCallbackUrl(), ProvisioningError));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "http://console.example" }, () => assert.throws(() => consoleCallbackUrl(), /not https/));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "not a url" }, () => assert.throws(() => consoleCallbackUrl(), /not an address/));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "https://console.example/" }, () => assert.equal(consoleCallbackUrl(), "https://console.example"));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "https://console.example//" }, () => assert.equal(consoleCallbackUrl(), "https://console.example"));
  // The message names the variable that was read.
  withEnv({ ...sh, NEXT_PUBLIC_APP_URL: "http://console.example" }, () => assert.throws(() => consoleCallbackUrl(), /NEXT_PUBLIC_APP_URL \(http:\/\/console.example\) is not https/));
  withEnv({ ...sh, VM_CALLBACK_BASE_URL: "http://console.example" }, () => assert.throws(() => consoleCallbackUrl(), /VM_CALLBACK_BASE_URL \(/));
  for (const bad of ["https://console.example/cc", "https://console.example/?x=1", "https://u:p@console.example", "https://console.example/#a"]) {
    withEnv({ ...sh, VM_CALLBACK_BASE_URL: bad }, () => assert.throws(() => consoleCallbackUrl(), /more than an origin/, bad));
  }
  withEnv({ ...sh, NEXT_PUBLIC_APP_URL: "https://console.example" }, () => assert.equal(consoleCallbackUrl(), "https://console.example"));
});

test("agent domain: the cloud reads NEXT_PUBLIC_VM_DOMAIN_SUFFIX as before", () => {
  withEnv({}, () => assert.equal(defaultDomainSuffix(), LEGACY_DOMAIN_SUFFIX));
  withEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_VM_DOMAIN_SUFFIX: "ccl.bot" }, () => assert.equal(defaultDomainSuffix(), "ccl.bot"));
  withEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_VM_DOMAIN_SUFFIX: "not a domain" }, () => assert.equal(defaultDomainSuffix(), LEGACY_DOMAIN_SUFFIX));
  // The runtime name wins where it is set.
  withEnv({ NEXT_PUBLIC_VM_DOMAIN_SUFFIX: "ccl.bot", VM_DOMAIN_SUFFIX: "agents.example.com" }, () => assert.equal(defaultDomainSuffix(), "agents.example.com"));
});

test("agent domain: self-hosted refuses the legacy fallback", () => {
  withEnv({ SELF_HOSTED: "true" }, () => {
    assert.equal(agentDomainSuffix(), null);
    assert.throws(() => defaultDomainSuffix(), (e) => e instanceof ProvisioningError && /VM_DOMAIN_SUFFIX/.test(e.message));
  });
  withEnv({ SELF_HOSTED: "true", VM_DOMAIN_SUFFIX: "nope" }, () => assert.equal(agentDomainSuffix(), null));
  withEnv({ SELF_HOSTED: "true", VM_DOMAIN_SUFFIX: ".Agents.Example.com." }, () => assert.equal(defaultDomainSuffix(), "agents.example.com"));
  // The value built into the image is ours: a self-hosted console never takes it.
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_VM_DOMAIN_SUFFIX: "ccl.bot" }, () => assert.equal(agentDomainSuffix(), null));
});

test("agent domain: a bad VM_DOMAIN_SUFFIX does not hide a good built-in one in the cloud", () => {
  withEnv({ VM_DOMAIN_SUFFIX: "ccl..bot", NEXT_PUBLIC_VM_DOMAIN_SUFFIX: "ccl.bot" }, () => assert.equal(defaultDomainSuffix(), "ccl.bot"));
});

test("console site: ours in the cloud, the console's own self-hosted", () => {
  withEnv({}, () => assert.equal(consoleSite(), "controlclaw.com"));
  withEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_APP_URL: "https://controlclaw.com" }, () => assert.equal(consoleSite(), "controlclaw.com"));
  // No guessing: the exact host, so a sibling name is not the same site unless the owner says so.
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://console.example.com" }, () => {
    assert.equal(consoleSite(), "console.example.com");
    assert.equal(sharesConsoleSite({ domainSuffix: "agents.example.com" }), false);
    assert.equal(sharesConsoleSite({ domainSuffix: "agents.console.example.com" }), true);
    assert.equal(sharesConsoleSite({ domainSuffix: "vm.controlclaw.com" }), false);
  });
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://console.example.com", CONSOLE_SITE: "example.com" }, () =>
    assert.equal(sharesConsoleSite({ domainSuffix: "agents.example.com" }), true),
  );
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://console.example.co.uk" }, () => {
    assert.equal(consoleSite(), "console.example.co.uk");
    assert.equal(sharesConsoleSite({ domainSuffix: "evil.co.uk" }), false);
  });
  // Names shared with strangers: two different IPs under sslip.io are never one site.
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://console.203-0-113-7.sslip.io" }, () => {
    assert.equal(sharesConsoleSite({ domainSuffix: "198-51-100-9.sslip.io" }), false);
    assert.equal(sharesConsoleSite({ domainSuffix: "203-0-113-7.sslip.io" }), false);
  });
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://my-console.vercel.app" }, () =>
    assert.equal(sharesConsoleSite({ domainSuffix: "other.vercel.app" }), false),
  );
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: "https://203.0.113.7" }, () => assert.equal(consoleSite(), null));
  const long = "controlclaw-console.internal-department-name.example-company.com";
  withEnv({ SELF_HOSTED: "true", NEXT_PUBLIC_APP_URL: `https://${long}` }, () => assert.equal(consoleSite(), long));
  withEnv({ SELF_HOSTED: "true" }, () => {
    assert.equal(consoleSite(), null);
    assert.equal(sharesConsoleSite({ domainSuffix: "agents.example.com" }), false);
  });
});

test("ACME email: nothing passed in the cloud unless set; required self-hosted", () => {
  withEnv({ VERCEL_ENV: "production" }, () => assert.deepEqual(acmeEmailVars(), {}));
  withEnv({}, () => assert.deepEqual(acmeEmailVars(), {}));
  withEnv({ ACME_EMAIL: "ops@example.com" }, () => assert.deepEqual(acmeEmailVars(), { caddy_acme_email: "ops@example.com" }));
  withEnv({ ACME_EMAIL: "nope" }, () => assert.throws(() => acmeEmailVars(), ProvisioningError));
  withEnv({ ACME_EMAIL: "a@b.c\"; x" }, () => assert.throws(() => acmeEmailVars(), ProvisioningError));
  for (const bad of ["a$(id)@b.co", "a`id`@b.co", "a;b@c.co", "a@b.co;x", "a b@c.co", "a@b"]) {
    withEnv({ ACME_EMAIL: bad }, () => assert.throws(() => acmeEmailVars(), ProvisioningError, bad));
  }
  withEnv({ ACME_EMAIL: "first.last+certs@mail.example.co.uk" }, () =>
    assert.deepEqual(acmeEmailVars(), { caddy_acme_email: "first.last+certs@mail.example.co.uk" }),
  );
  withEnv({ SELF_HOSTED: "true" }, () => assert.throws(() => acmeEmailVars(), /ACME_EMAIL/));
  withEnv({ SELF_HOSTED: "true", ACME_EMAIL: "me@example.com" }, () => assert.deepEqual(acmeEmailVars(), { caddy_acme_email: "me@example.com" }));
});

test("cron: exactly the pool, base image and billing jobs are cloud-only", () => {
  const cloudOnly = CRON_JOB_NAMES.filter((n) => (CRON_JOBS[n] as { cloudOnly?: true }).cloudOnly);
  // `billing-expiry` comes from app/(payments); a build without that folder has no such job.
  const expected = ["base-image-check", "billing-expiry", "ready-pool-reconcile"].filter((n) => (CRON_JOB_NAMES as readonly string[]).includes(n));
  assert.deepEqual(cloudOnly.sort(), expected);
});

test("cron: a cloud-only job is skipped self-hosted, before its lease", async () => {
  const { runCronJob } = await import("@/app/(cron)/lib/run.server");
  let ran = false;
  const jobs = { probe: { cloudOnly: true as const, schedule: "* * * * *", maxDuration: 60, title: "probe", run: async () => { ran = true; } } };
  const prev = process.env.SELF_HOSTED;
  process.env.SELF_HOSTED = "true";
  try {
    const result = await runCronJob("probe", jobs);
    assert.equal(result.status, 200);
    assert.match(String(result.body.skipped), /cloud/);
    assert.equal(ran, false);
  } finally {
    if (prev === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = prev;
  }
});

test("ENABLE_MITM_PROVISIONING=false / ENABLE_DISK_ENCRYPTION=false: honoured everywhere in the cloud, ignored self-hosted", () => {
  const off = { ENABLE_MITM_PROVISIONING: "false", ENABLE_DISK_ENCRYPTION: "false" };
  const read = () => [mitmProvisioningEnabled(), diskEncryptionEnabled({ secured: true }), pairingOpts().encryption];
  // The cloud: unchanged, production included.
  for (const env of [{ VERCEL_ENV: "production" }, { VERCEL_ENV: "production", SELF_HOSTED: "true" }, { VERCEL_ENV: "preview" }, {}, { SELF_HOSTED: "true", SELF_HOSTED_DEV: "true" }]) {
    withEnv({ ...env, ...off }, () => assert.deepEqual(read(), [false, false, false], JSON.stringify(env)));
  }
  withEnv({ SELF_HOSTED: "true", ...off }, () => assert.deepEqual(read(), [true, true, true]));
  // Not set: on, everywhere.
  for (const env of [{ VERCEL_ENV: "production" }, {}, { SELF_HOSTED: "true" }]) withEnv(env, () => assert.deepEqual(read(), [true, true, true]));
});

test("create prerequisites: the inert SSH key is made on first use self-hosted, not required up front", () => {
  const ok = { VM_CALLBACK_BASE_URL: "https://console.example.com", ACME_EMAIL: "ops@example.com", VM_PROXY_IP: "198.51.100.7" };
  // The default firewall it would make needs the proxy address: refused up front without it, unless
  // a firewall is named.
  withEnv({ SELF_HOSTED: "true", ...ok, VM_PROXY_IP: undefined }, () => assert.throws(() => assertCreatePrerequisites(), /VM_PROXY_IP/));
  withEnv({ SELF_HOSTED: "true", ...ok, VM_PROXY_IP: undefined, HCLOUD_FIREWALL_ID: "7" }, () => assert.equal(assertCreatePrerequisites(), "https://console.example.com"));
  withEnv({ SELF_HOSTED: "true", ...ok }, () => assert.equal(assertCreatePrerequisites(), "https://console.example.com"));
  // The synchronous reader still refuses rather than let Hetzner set a root password, if nothing made the key first.
  withEnv({ SELF_HOSTED: "true", ...ok }, () => assert.throws(() => operatorSshKeys(), /HCLOUD_NO_ACCESS_SSH_KEY/));
  withEnv({ SELF_HOSTED: "true", ...ok, HCLOUD_NO_ACCESS_SSH_KEY: "inert" }, () => assert.deepEqual(operatorSshKeys(), ["inert"]));
  // The cloud: unchanged. Production logs and goes on, dev uses its own keys.
  withEnv({ VERCEL_ENV: "production" }, () => {
    assert.equal(assertCreatePrerequisites(), "https://controlclaw.com");
    assert.deepEqual(operatorSshKeys(), []);
  });
  withEnv({ HCLOUD_SSH_KEYS: "dev-key" }, () => assert.deepEqual(operatorSshKeys(), ["dev-key"]));
  withEnv({ SELF_HOSTED: "true", SELF_HOSTED_DEV: "true", ...ok, HCLOUD_SSH_KEYS: "dev-key" }, () => {
    assert.equal(assertCreatePrerequisites(), "https://console.example.com");
    assert.deepEqual(operatorSshKeys(), ["dev-key"]);
  });
});
