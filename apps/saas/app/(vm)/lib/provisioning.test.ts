/**
 * Unit tests for the deterministic provisioning logic (no Hetzner/DB calls).
 * Run: npx tsx "app/(vm)/lib/provisioning.test.ts"
 */
import assert from "node:assert/strict";
import {
  agentSshDebug,
  buildCloudInit,
  buildMitmCloudInit,
  egressFirewallRules,
  firewallRulesMatch,
  HetznerApiError,
  operatorSshKeys,
  PROD_ANSIBLE_REPO,
} from "./hetzner";
import {
  agentSecuredDefault,
  ansibleUpdatePin,
  assertSecuredProvisioning,
  devSecuredSource,
  mitmProvisioningEnabled,
  isUnbuildableHere,
  resolveAnsibleSource,
  ProvisioningError,
} from "./provisioning";

// The dev-secured switches are read from the environment, and the environment here is a developer's
// own `.env` — a box that is mid-round has both of them set. Clear them once, up front, so every
// test below is about the default; the tests that are about the mode set them themselves.
delete process.env.DEV_SECURED_ANSIBLE_BRANCH;
delete process.env.DEV_SECURED_ANSIBLE_REPO;

// The progress channel a real provisioning run passes; the token is a secret like any other.
const PROGRESS = { url: "https://cc.test/api/vm-agent/provision", token: "PROV-SECRET", vmId: "abc" };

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

t("buildCloudInit embeds repo + extra vars", () => {
  const ci = buildCloudInit({ vm_id: "abc" });
  // `--full` because the default repo is the test one; see the dev-secured test below.
  assert.match(ci, /ansible-pull --full -U https:\/\/github\.com\/madarco\/controlclaw-ansible-test\.git/);
  // The vars travel in a root-only file, named on the command line — never inline.
  assert.match(ci, /path: \/root\/cc-ansible-vars\.json/);
  assert.match(ci, /permissions: "0600"/);
  // `ssh_debug` is added for every box by buildCloudInit itself, ahead of the caller's own vars so
  // a caller that passes one wins. Its value is env-dependent — there is a test for it further down.
  assert.match(ci, /\{"ssh_debug":"(true|false)","vm_id":"abc"\}/);
  assert.match(ci, / -e @\/root\/cc-ansible-vars\.json/);
  // No extra vars at all: no file, and no -e.
  assert.ok(!buildCloudInit().includes("cc-ansible-vars.json"));
});

// The leak this exists to stop: `ansible-pull` prints its own argv as its first line of output,
// and everything it prints ends up in /var/log/cloud-init-output.log. A secret on that command
// line is a secret in a log file that gets copied off boxes.
t("a box secret is never on the ansible-pull command line", () => {
  for (const ci of [
    buildCloudInit({ vm_id: "abc", vm_bootstrap_token: "BOOT-SECRET" }),
    buildCloudInit({ vm_id: "abc", vm_private_key: "KEY-SECRET" }, { progress: PROGRESS }),
    buildMitmCloudInit({ vm_id: "m1", vm_bootstrap_token: "BOOT-SECRET" }),
  ]) {
    const runcmd = ci.slice(ci.indexOf("runcmd:"));
    assert.ok(!runcmd.includes("BOOT-SECRET"), "bootstrap token reached runcmd");
    assert.ok(!runcmd.includes("KEY-SECRET"), "private key reached runcmd");
    assert.ok(!/ -e '/.test(runcmd), "extra vars are still inline");
  }
});

t("buildCloudInit bootstraps ansible without a PPA", () => {
  const ci = buildCloudInit({ vm_id: "abc" });
  // The PPA cost a second full apt update; ansible-core comes straight from Ubuntu.
  assert.ok(!ci.includes("add-apt-repository"), "must not add a PPA");
  assert.ok(!ci.includes("software-properties-common"), "PPA helper is no longer needed");
  assert.match(ci, /- ansible-core/);
  // The three collections the role actually uses must still be installed explicitly, since
  // ansible-core ships none of them.
  assert.match(ci, /ansible-galaxy collection install community\.docker community\.general ansible\.posix/);
});

t("buildCloudInit with progress writes the reporter and wraps the pull", () => {
  const ci = buildCloudInit(
    { vm_id: "abc", vm_bootstrap_token: "BOOT-SECRET" },
    { progress: { url: "https://cc.test/api/vm-agent/provision", token: "PROV-SECRET", vmId: "abc" } },
  );
  // Both files, in the one write_files block.
  assert.match(ci, /write_files:\n  - path: \/root\/cc-ansible-vars\.json/);
  assert.match(ci, /path: \/usr\/local\/bin\/cc-provision-report/);
  assert.match(ci, /permissions: "0700"/);
  // The reporter knows both secrets so it can drop log lines that echo them.
  assert.match(ci, /SECRETS = \[s for s in \["PROV-SECRET","BOOT-SECRET",""\]/);
  assert.match(ci, /cc-provision-report started/);
  assert.match(ci, /cc-provision-report running/);
  assert.match(ci, /ansible-pull .* > \/var\/log\/ansible-pull\.log 2>&1; echo \$\? > \/run\/cc-ansible-rc/);
  assert.match(ci, /cc-provision-report finished \$\(cat \/run\/cc-ansible-rc\)/);
  // Without progress the old shape stands.
  assert.ok(!buildCloudInit({ vm_id: "abc" }).includes("cc-provision-report"));
});

t("buildMitmCloudInit shares the same bootstrap", () => {
  const ci = buildMitmCloudInit({ vm_id: "m1" });
  assert.ok(!ci.includes("add-apt-repository"));
  assert.match(ci, /- ansible-core/);
});

t("buildCloudInit honors repo + branch override", () => {
  const ci = buildCloudInit({ x: "1" }, { repoUrl: "https://example.com/r.git", branch: "unstable" });
  assert.match(ci, /-U https:\/\/example\.com\/r\.git -C unstable/);
});

t("buildMitmCloudInit forces box_role=mitm", () => {
  const ci = buildMitmCloudInit({ vm_id: "m1" });
  assert.match(ci, /"box_role":"mitm"/);
  assert.match(ci, /"vm_id":"m1"/);
});

// Both `ensureOrgMitmBox` and `rebuildOrgMitmBox` spread this into the vars they hand
// buildMitmCloudInit. Without it self-update.yml writes no pin, the box reports
// `supported: false`, and the firewall stays rebuild-only — which is exactly how every
// firewall created before this change behaves, so the absence is silent.
t("a mitm box carries the update pin into cloud-init", () => {
  const ci = buildMitmCloudInit({ vm_id: "m1", org_id: "o1", ...ansibleUpdatePin({ secured: true }) });
  assert.match(ci, /"ansible_repo_url":"https:\/\/github\.com\/madarco\/controlclaw-ansible\.git"/);
  assert.match(ci, /"ansible_branch":"main"/);
  assert.match(ci, /"update_allow_unverified":"(true|false)"/);
  assert.match(ci, /"box_role":"mitm"/);
});

t("secured: production repo + main allowed", () => {
  assert.doesNotThrow(() =>
    assertSecuredProvisioning({ secured: true, repoUrl: PROD_ANSIBLE_REPO, branch: "main" }),
  );
});

t("secured: alternate repo rejected", () => {
  assert.throws(
    () => assertSecuredProvisioning({ secured: true, repoUrl: "https://evil/x.git" }),
    ProvisioningError,
  );
});

t("secured: @unstable branch rejected", () => {
  assert.throws(
    () => assertSecuredProvisioning({ secured: true, branch: "unstable" }),
    ProvisioningError,
  );
});

t("secured: disabling encryption rejected", () => {
  assert.throws(
    () => assertSecuredProvisioning({ secured: true, skipEncryption: true }),
    ProvisioningError,
  );
});

t("dev: overrides allowed", () => {
  const src = resolveAnsibleSource({ secured: false, repoUrl: "https://x/y.git", branch: "feat" });
  assert.equal(src.repoUrl, "https://x/y.git");
  assert.equal(src.branch, "feat");
});

t("secured: resolves to pinned prod main regardless of input", () => {
  const src = resolveAnsibleSource({ secured: true });
  assert.equal(src.repoUrl, PROD_ANSIBLE_REPO);
  assert.equal(src.branch, "main");
});

/** Run `fn` with ALLOW_UNSECURED_AGENTS/VERCEL_ENV set, then restore. */
const withEnv = (env: Record<string, string | undefined>, fn: () => void) => {
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

t("agents: secured by default", () => {
  withEnv({ ALLOW_UNSECURED_AGENTS: undefined, VERCEL_ENV: undefined }, () => {
    assert.equal(agentSecuredDefault(), true);
  });
});

t("agents: ALLOW_UNSECURED_AGENTS=true opts out in dev", () => {
  withEnv({ ALLOW_UNSECURED_AGENTS: "true", VERCEL_ENV: undefined }, () => {
    assert.equal(agentSecuredDefault(), false);
  });
});

t("agents: only the exact string 'true' opts out", () => {
  withEnv({ ALLOW_UNSECURED_AGENTS: "1", VERCEL_ENV: undefined }, () => {
    assert.equal(agentSecuredDefault(), true);
  });
});

t("agents: opt-out ignored on Vercel production", () => {
  withEnv({ ALLOW_UNSECURED_AGENTS: "true", VERCEL_ENV: "production" }, () => {
    assert.equal(agentSecuredDefault(), true);
  });
});

t("two-box provisioning is on by default and off only when explicitly disabled", () => {
  withEnv({ ENABLE_MITM_PROVISIONING: undefined }, () => assert.equal(mitmProvisioningEnabled(), true));
  withEnv({ ENABLE_MITM_PROVISIONING: "true" }, () => assert.equal(mitmProvisioningEnabled(), true));
  withEnv({ ENABLE_MITM_PROVISIONING: "false" }, () => assert.equal(mitmProvisioningEnabled(), false));
});

t("egress firewall: 80/443 from the proxy, everything out to the mitm box only", () => {
  const rules = egressFirewallRules("10.0.0.2", "203.0.113.9", false);
  assert.equal(rules.length, 4);
  assert.ok(rules.every((r) => r.direction !== "in" || r.source_ips?.[0] === "203.0.113.9/32"));
  assert.ok(rules.every((r) => r.direction !== "out" || r.destination_ips?.[0] === "10.0.0.2/32"));
  assert.ok(!rules.some((r) => r.port === "22"));
});

t("egress firewall: 22 from anywhere only under AGENT_SSH_DEBUG", () => {
  const withSsh = egressFirewallRules("10.0.0.2", "203.0.113.9", true);
  assert.ok(withSsh.some((r) => r.port === "22" && r.source_ips?.includes("0.0.0.0/0")));
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: undefined }, () => {
    assert.ok(egressFirewallRules("10.0.0.2", "203.0.113.9").some((r) => r.port === "22"));
  });
  withEnv({ AGENT_SSH_DEBUG: undefined, VERCEL_ENV: undefined }, () => {
    assert.ok(!egressFirewallRules("10.0.0.2", "203.0.113.9").some((r) => r.port === "22"));
  });
});

// ---- operator access: no key of ours on a production box, and no open 22 (T-56) ----

t("ssh keys: dev names whatever HCLOUD_SSH_KEYS names, trimming blanks", () => {
  withEnv({ HCLOUD_SSH_KEYS: " owner@example.com , controlclaw-e2e ,, ", VERCEL_ENV: undefined }, () => {
    assert.deepEqual(operatorSshKeys(), ["owner@example.com", "controlclaw-e2e"]);
  });
});

t("ssh keys: unset means none", () => {
  withEnv({ HCLOUD_SSH_KEYS: undefined, VERCEL_ENV: undefined }, () => {
    assert.deepEqual(operatorSshKeys(), []);
  });
});

t("ssh keys: production ignores HCLOUD_SSH_KEYS and sends only the no-access key", () => {
  withEnv(
    { HCLOUD_SSH_KEYS: "owner@example.com", HCLOUD_NO_ACCESS_SSH_KEY: "controlclaw-no-access", VERCEL_ENV: "production" },
    () => {
      assert.deepEqual(operatorSshKeys(), ["controlclaw-no-access"]);
    },
  );
});

// Not the good state — the box gets a Hetzner root password — but it must not throw: a missing env
// var cannot be the thing that stops a customer's agent from being created.
t("ssh keys: production with no no-access key sends none rather than failing", () => {
  withEnv({ HCLOUD_SSH_KEYS: "owner@example.com", HCLOUD_NO_ACCESS_SSH_KEY: undefined, VERCEL_ENV: "production" }, () => {
    assert.deepEqual(operatorSshKeys(), []);
  });
});

t("AGENT_SSH_DEBUG is dev-only", () => {
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: undefined }, () => assert.equal(agentSshDebug(), true));
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: "preview" }, () => assert.equal(agentSshDebug(), true));
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: "production" }, () => assert.equal(agentSshDebug(), false));
  withEnv({ AGENT_SSH_DEBUG: "1", VERCEL_ENV: undefined }, () => assert.equal(agentSshDebug(), false));
  withEnv({ AGENT_SSH_DEBUG: undefined, VERCEL_ENV: undefined }, () => assert.equal(agentSshDebug(), false));
});

t("cloud-init tells every box whether SSH is open, and a caller can still override it", () => {
  withEnv({ AGENT_SSH_DEBUG: undefined, VERCEL_ENV: undefined }, () => {
    assert.match(buildCloudInit({ vm_id: "abc" }), /"ssh_debug":"false"/);
    assert.match(buildMitmCloudInit({ vm_id: "abc" }), /"ssh_debug":"false"/);
  });
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: undefined }, () => {
    assert.match(buildCloudInit({ vm_id: "abc" }), /"ssh_debug":"true"/);
  });
  // Production ignores the flag, so the box is told to lock itself down even if the env says otherwise.
  withEnv({ AGENT_SSH_DEBUG: "true", VERCEL_ENV: "production" }, () => {
    assert.match(buildCloudInit({ vm_id: "abc" }), /"ssh_debug":"false"/);
  });
  withEnv({ AGENT_SSH_DEBUG: undefined, VERCEL_ENV: undefined }, () => {
    assert.match(buildCloudInit({ vm_id: "abc", ssh_debug: "true" }), /"ssh_debug":"true"/);
  });
  // No vars at all still means no extra-vars file, as before.
  assert.doesNotMatch(buildCloudInit(), /ssh_debug/);
});

t("firewallRulesMatch ignores order and spots a flipped ssh flag or moved mitm IP", () => {
  const a = egressFirewallRules("10.0.0.2", "203.0.113.9", true);
  assert.ok(firewallRulesMatch([...a].reverse(), a));
  assert.ok(!firewallRulesMatch(egressFirewallRules("10.0.0.2", "203.0.113.9", false), a));
  assert.ok(!firewallRulesMatch(egressFirewallRules("10.0.0.3", "203.0.113.9", true), a));
});

// ---- the update pin: what a box is allowed to pull later ----

t("update pin: a secured box is pinned to the prod repo and main, whatever was asked for", () => {
  const pin = ansibleUpdatePin({ secured: true });
  assert.equal(pin.ansible_repo_url, PROD_ANSIBLE_REPO);
  assert.equal(pin.ansible_branch, "main");
});

t("update pin: an unsecured box records the dev repo it actually came from", () => {
  // Explicitly unset: a developer with DEV_ANSIBLE_REPO_URL in their .env is testing a role
  // change on a real box, and this case is about the default.
  withEnv({ DEV_ANSIBLE_REPO_URL: undefined, DEV_ANSIBLE_BRANCH: undefined }, () => {
    const pin = ansibleUpdatePin({ secured: false });
    assert.match(pin.ansible_repo_url, /controlclaw-ansible-test\.git$/);
  });
});

// The only way to try a role change on a real box before it is merged. It must never reach a
// secured box, and the update pin must record the same source cloud-init actually used — a box
// that later pulls from somewhere else than it booted from is worse than one that cannot update.
t("dev repo override: an unsecured box follows DEV_ANSIBLE_REPO_URL, and its pin agrees", () => {
  withEnv({ DEV_ANSIBLE_REPO_URL: "https://tunnel.example/ansible.git", DEV_ANSIBLE_BRANCH: "wip" }, () => {
    const src = resolveAnsibleSource({ secured: false });
    assert.equal(src.repoUrl, "https://tunnel.example/ansible.git");
    assert.equal(src.branch, "wip");
    const pin = ansibleUpdatePin({ secured: false });
    assert.equal(pin.ansible_repo_url, "https://tunnel.example/ansible.git");
    assert.equal(pin.ansible_branch, "wip");
  });
});

t("dev repo override: an explicit repoUrl wins over the env, and takes its branch with it", () => {
  withEnv({ DEV_ANSIBLE_REPO_URL: "https://tunnel.example/ansible.git", DEV_ANSIBLE_BRANCH: "wip" }, () => {
    const src = resolveAnsibleSource({ secured: false, repoUrl: "https://x/y.git" });
    assert.equal(src.repoUrl, "https://x/y.git");
    // Not "wip": that branch belongs to the other repo, and ansible-pull would clone a ref
    // that does not exist there.
    assert.equal(src.branch, undefined);
  });
});

t("dev repo override: a secured box is refused, not quietly redirected", () => {
  withEnv({ DEV_ANSIBLE_REPO_URL: "https://tunnel.example/ansible.git" }, () => {
    // The env never reaches the secured branch, and an explicit override is a hard error.
    assert.equal(resolveAnsibleSource({ secured: true }).repoUrl, PROD_ANSIBLE_REPO);
    assert.throws(() => resolveAnsibleSource({ secured: true, repoUrl: "https://tunnel.example/ansible.git" }), ProvisioningError);
  });
});

t("dev repo override: ignored on Vercel production", () => {
  withEnv({ DEV_ANSIBLE_REPO_URL: "https://tunnel.example/ansible.git", VERCEL_ENV: "production" }, () => {
    assert.equal(resolveAnsibleSource({ secured: false }).repoUrl, undefined);
  });
});

// ---- dev-secured: a real pair, built from a branch that is not merged yet ----

t("dev-secured: off unless a branch is named", () => {
  withEnv({ DEV_SECURED_ANSIBLE_BRANCH: undefined }, () => {
    assert.equal(devSecuredSource(), null);
    assert.equal(resolveAnsibleSource({ secured: true }).repoUrl, PROD_ANSIBLE_REPO);
  });
});

t("dev-secured: a named branch moves the whole pair, and the pin agrees", () => {
  withEnv({ DEV_SECURED_ANSIBLE_BRANCH: "round7", DEV_SECURED_ANSIBLE_REPO: undefined, VERCEL_ENV: undefined }, () => {
    const src = resolveAnsibleSource({ secured: true });
    assert.match(src.repoUrl!, /controlclaw-ansible-test\.git$/);
    assert.equal(src.branch, "round7");
    // The pin is what a later in-place update pulls. A pair that boots from the test branch and
    // then updates itself from production main is the worst of both.
    const pin = ansibleUpdatePin({ secured: true });
    assert.equal(pin.ansible_repo_url, src.repoUrl);
    assert.equal(pin.ansible_branch, "round7");
  });
});

t("dev-secured: a box may serve the branch itself", () => {
  withEnv({ DEV_SECURED_ANSIBLE_BRANCH: "round7", DEV_SECURED_ANSIBLE_REPO: "https://tunnel.example/", VERCEL_ENV: undefined }, () => {
    assert.equal(resolveAnsibleSource({ secured: true }).repoUrl, "https://tunnel.example/");
  });
});

t("dev-secured: never the production repo, whatever is asked for", () => {
  withEnv({ DEV_SECURED_ANSIBLE_BRANCH: "round7", DEV_SECURED_ANSIBLE_REPO: PROD_ANSIBLE_REPO, VERCEL_ENV: undefined }, () => {
    assert.throws(() => resolveAnsibleSource({ secured: true }), ProvisioningError);
  });
});

t("dev-secured: never a published ref of the test repo", () => {
  for (const branch of ["main", "prod"]) {
    withEnv({ DEV_SECURED_ANSIBLE_BRANCH: branch, VERCEL_ENV: undefined }, () => {
      assert.throws(() => devSecuredSource(), ProvisioningError);
    });
  }
});

t("dev-secured: ignored on Vercel production", () => {
  withEnv({ DEV_SECURED_ANSIBLE_BRANCH: "round7", VERCEL_ENV: "production" }, () => {
    assert.equal(devSecuredSource(), null);
    assert.equal(resolveAnsibleSource({ secured: true }).repoUrl, PROD_ANSIBLE_REPO);
  });
});

t("dev-secured: still no unencrypted disk", () => {
  assert.throws(
    () => assertSecuredProvisioning({ secured: true, devSecured: true, repoUrl: "https://tunnel.example/", skipEncryption: true }),
    ProvisioningError,
  );
});

t("dev-secured: a non-production repo gets a full clone, production keeps the shallow one", () => {
  // ansible-pull's default `--depth 1` needs git's smart HTTP; a branch served as plain files
  // over a tunnel only speaks dumb HTTP and refuses a shallow clone outright.
  assert.match(buildCloudInit({ vm_id: "a" }, { repoUrl: "https://tunnel.example/", branch: "round7" }), /ansible-pull --full -U/);
  assert.match(buildCloudInit({ vm_id: "a" }, { repoUrl: PROD_ANSIBLE_REPO, branch: "main" }), /ansible-pull -U/);
  assert.doesNotMatch(buildCloudInit({ vm_id: "a" }, { repoUrl: PROD_ANSIBLE_REPO, branch: "main" }), /--full/);
});

t("update pin: the 24h rule is only relaxed by the exact string 'true'", () => {
  const before = process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED;
  process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED = "true";
  assert.equal(ansibleUpdatePin({ secured: true }).update_allow_unverified, "true");
  for (const v of ["1", "yes", "TRUE", ""]) {
    process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED = v;
    assert.equal(ansibleUpdatePin({ secured: true }).update_allow_unverified, "false", `"${v}" must not relax it`);
  }
  delete process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED;
  assert.equal(ansibleUpdatePin({ secured: true }).update_allow_unverified, "false");
  if (before !== undefined) process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED = before;
});


// Which Hetzner refusals mean "ask for the next candidate". Both were measured on 2026-09-28: a 412
// for a sold-out type in hel1, and a 422 for cpx21 in nbg1, which /datacenters wrongly called
// supported. Getting this wrong in either direction is expensive — too narrow and a create fails that
// would have worked one candidate later; too wide and a genuine bug in our request is retried and
// then reported to the customer as "out of stock".
t("a 412 resource_unavailable means try the next candidate", () => {
  const e = new HetznerApiError(412, JSON.stringify({ error: { code: "resource_unavailable", message: "no resources" } }));
  assert.ok(isUnbuildableHere(e));
});

t("a 422 unsupported-location means try the next candidate", () => {
  const e = new HetznerApiError(422, JSON.stringify({ error: { code: "invalid_input", message: "unsupported location for server type" } }));
  assert.ok(isUnbuildableHere(e));
});

t("any OTHER invalid_input is a bug in our request and is not swallowed", () => {
  const e = new HetznerApiError(422, JSON.stringify({ error: { code: "invalid_input", message: "name is invalid" } }));
  assert.ok(!isUnbuildableHere(e), "a bad name must surface, not look like a stock problem");
});

t("a uniqueness error, an auth failure and a non-Hetzner error are not retried", () => {
  assert.ok(!isUnbuildableHere(new HetznerApiError(409, JSON.stringify({ error: { code: "uniqueness_error" } }))));
  assert.ok(!isUnbuildableHere(new HetznerApiError(401, JSON.stringify({ error: { code: "unauthorized" } }))));
  assert.ok(!isUnbuildableHere(new Error("network went away")));
  assert.ok(!isUnbuildableHere(null));
});

console.log(fails === 0 ? "\n🎉 PROVISIONING UNIT TESTS PASSED" : `\n💥 ${fails} failed`);
process.exit(fails);
