/**
 * Unit tests for where a box's hostname comes from (agent-domain.ts).
 * Run: npx tsx "app/(agents)/lib/agent-domain.test.ts"
 */
import assert from "node:assert/strict";
import { agentHostname, agentPagesOrigin, defaultDomainSuffix, hostLabels, LEGACY_DOMAIN_SUFFIX, parseDomainSuffix, sharesConsoleSite } from "./agent-domain";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const withEnv = (value: string | undefined, fn: () => void) => {
  const was = process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX;
  if (value === undefined) delete process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX;
  else process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX = value;
  try {
    fn();
  } finally {
    if (was === undefined) delete process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX;
    else process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX = was;
  }
};

t("the hostname is the box's own name under the box's own suffix", () => {
  assert.equal(agentHostname({ name: "marcobot", domainSuffix: "ccl.bot" }), "marcobot.ccl.bot");
  assert.equal(agentHostname({ name: "opsbot", domainSuffix: LEGACY_DOMAIN_SUFFIX }), "opsbot.vm.controlclaw.com");
});

t("nothing configured: new boxes keep today's suffix", () => {
  withEnv(undefined, () => assert.equal(defaultDomainSuffix(), "vm.controlclaw.com"));
  withEnv("", () => assert.equal(defaultDomainSuffix(), "vm.controlclaw.com"));
});

t("a configured suffix is normalised", () => {
  withEnv("ccl.bot", () => assert.equal(defaultDomainSuffix(), "ccl.bot"));
  withEnv(" .CCL.bot. ", () => assert.equal(defaultDomainSuffix(), "ccl.bot"));
  withEnv("cclbot.dev", () => assert.equal(defaultDomainSuffix(), "cclbot.dev"));
});

t("a value that is not a domain falls back instead of minting unroutable names", () => {
  for (const bad of ["bot", "ccl..bot", "-ccl.bot", "ccl.bot/", "ccl bot.dev", "https://ccl.bot", "*.ccl.bot", "a".repeat(60) + ".bot"]) {
    assert.equal(parseDomainSuffix(bad), null, bad);
    withEnv(bad, () => assert.equal(defaultDomainSuffix(), LEGACY_DOMAIN_SUFFIX, bad));
  }
});

t("labels carry the handle and the suffix, both valid Hetzner label values", () => {
  const labels = hostLabels({ name: "marcobot", domainSuffix: "ccl.bot" });
  assert.deepEqual(labels, { "cc-host": "marcobot", "cc-domain": "ccl.bot" });
  // Hetzner: at most 63 characters, alphanumerics, `-`, `_`, `.`, starting and ending alphanumeric.
  for (const v of Object.values(labels)) assert.match(v, /^[a-z0-9A-Z](?:[-a-z0-9_.A-Z]{0,61}[a-z0-9A-Z])?$/);
});

t("only a box under controlclaw.com shares the console's site", () => {
  assert.equal(sharesConsoleSite({ domainSuffix: LEGACY_DOMAIN_SUFFIX }), true);
  assert.equal(sharesConsoleSite({ domainSuffix: "controlclaw.com" }), true);
  assert.equal(sharesConsoleSite({ domainSuffix: "ccl.bot" }), false);
  assert.equal(sharesConsoleSite({ domainSuffix: "cclbot.dev" }), false);
  assert.equal(sharesConsoleSite({ domainSuffix: "notcontrolclaw.com" }), false);
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nall passed");

assert.equal(agentHostname({ name: "handle", transportName: "p-stable", domainSuffix: "ccl.bot" }), "p-stable.ccl.bot");
assert.deepEqual(hostLabels({ name: "handle", transportName: "p-stable", domainSuffix: "ccl.bot" }), { "cc-host": "p-stable", "cc-domain": "ccl.bot", "cc-host-alias": "handle" });

// agentPagesOrigin: the one place agent links are built.
{
  assert.equal(agentPagesOrigin({ name: "nova", domainSuffix: "localhost" }), "https://nova.localhost");
  assert.equal(agentPagesOrigin({ name: "handle", transportName: "p-stable", domainSuffix: "ccl.bot" }), "https://p-stable.ccl.bot");
  assert.equal(agentPagesOrigin({ name: "handle", transportName: "p-stable", domainSuffix: "ccl.bot" }, { name: "handle" }), "https://handle.ccl.bot");
  // Remote access: the tailnet name when the box is served there, for either name (one per machine).
  assert.equal(agentPagesOrigin({ name: "nova", domainSuffix: "localhost" }, { tailnet: "nova.tail1234.ts.net." }), "https://nova.tail1234.ts.net");
  assert.equal(agentPagesOrigin({ name: "nova", domainSuffix: "localhost" }, { name: "handle", tailnet: "Nova.tail1234.ts.net" }), "https://nova.tail1234.ts.net");
  // Nothing but a ts.net name is taken.
  for (const bad of [null, "", "evil.example.com", "nova.ts.net.example.com", "a b.ts.net"]) assert.equal(agentPagesOrigin({ name: "nova", domainSuffix: "localhost" }, { tailnet: bad }), "https://nova.localhost", String(bad));
}
