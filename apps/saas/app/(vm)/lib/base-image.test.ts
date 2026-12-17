/**
 * Unit tests for the base image: which one a deployment boots from, and what a build box is told
 * to do. No Hetzner, no database.
 *
 * The cloud-config assertions are not decoration. One image now serves every customer AND both box
 * roles, so the whole safety argument for that is "the build runs the firewall role with ci_test,
 * scrubs what it writes anyway, and refuses to snapshot a disk where anything firewall-side is
 * live". Each of those three is a line in a generated shell script that nothing else checks.
 *
 * Run: npx tsx "app/(vm)/lib/base-image.test.ts"
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONNECTOR_IMAGE_DIGEST } from "@/app/(integrations)/lib/connector-catalog";
import {
  AGENT_DIST_DIR,
  AGENT_PUBLIC_BUNDLES,
  ANSIBLE_COMMIT_LABEL,
  BASE_IMAGE_CANDIDATE_LABEL,
  BASE_IMAGE_LABEL,
  BASE_IMAGE_MARKER,
  CADDY_DEB_SHA512,
  CADDY_VERSION,
  GBRAIN_BIN_DIR,
  PRESTAGE_DIR,
  RUNTIME_MARKERS_DIR,
  RUST_RELEASE_DIR,
  baseImageCloudInit,
  baseImageLabel,
  boxImageBuildScript,
  isCommitRef,
} from "./base-image";

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

/** Run `fn` with the given env, then restore. */
function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    fn();
  } finally {
    for (const [k, v] of before) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

const cloudInit = baseImageCloudInit({
  ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git",
  ansibleBranch: "main",
});

console.log("base image — which one a box boots from");

check("the live label by default", () => {
  withEnv({ USE_CANDIDATE_BASE_IMAGE: undefined, VERCEL_ENV: undefined }, () => {
    assert.equal(baseImageLabel(), BASE_IMAGE_LABEL);
  });
});

check("a dev server can opt into the candidate", () => {
  withEnv({ USE_CANDIDATE_BASE_IMAGE: "true", VERCEL_ENV: undefined }, () => {
    assert.equal(baseImageLabel(), BASE_IMAGE_CANDIDATE_LABEL);
  });
});

check("production ignores the override — customers never boot an unreviewed image", () => {
  withEnv({ USE_CANDIDATE_BASE_IMAGE: "true", VERCEL_ENV: "production" }, () => {
    assert.equal(baseImageLabel(), BASE_IMAGE_LABEL);
  });
});

check("anything but 'true' is off; surrounding whitespace is forgiven", () => {
  for (const value of ["1", "yes", "TRUE", "false", ""]) {
    withEnv({ USE_CANDIDATE_BASE_IMAGE: value, VERCEL_ENV: undefined }, () => {
      assert.equal(baseImageLabel(), BASE_IMAGE_LABEL, `value ${JSON.stringify(value)}`);
    });
  }
  // A value pasted with a stray space is still a yes — it is a developer's own .env, and silently
  // doing nothing is the worse failure here.
  withEnv({ USE_CANDIDATE_BASE_IMAGE: " true\n", VERCEL_ENV: undefined }, () => {
    assert.equal(baseImageLabel(), BASE_IMAGE_CANDIDATE_LABEL);
  });
});

check("the candidate label is not the live one", () => {
  assert.notEqual(BASE_IMAGE_CANDIDATE_LABEL, BASE_IMAGE_LABEL);
  // Hetzner label keys allow [A-Za-z0-9_.-], and a 40-char sha has to fit the VALUE.
  assert.match(ANSIBLE_COMMIT_LABEL, /^[A-Za-z0-9_.-]+$/);
});

console.log("\nbase image — what the build box is told to do");

check("it is a cloud-config that runs exactly one script", () => {
  assert.ok(cloudInit.startsWith("#cloud-config"), "must be a cloud-config document");
  assert.match(cloudInit, /runcmd:\n {2}- \/root\/build-base-image\.sh\n/);
});

check("it bakes BOTH roles, firewall first and agent second", () => {
  const mitm = cloudInit.indexOf('"box_role":"mitm"');
  const agent = cloudInit.indexOf(`-e '{"vm_id":"image-build"}'`);
  assert.ok(mitm > 0, "no firewall pass");
  assert.ok(agent > 0, "no agent pass");
  // Order matters: where the two passes touch the same thing, the agent's state must win.
  assert.ok(mitm < agent, "the firewall pass must run before the agent pass");
});

check("the firewall pass runs with ci_test, which is what keeps it inert", () => {
  assert.match(cloudInit, /"box_role":"mitm","ci_test":true/);
});

check("it bakes the brain role between the two, and with ci_test", () => {
  const mitm = cloudInit.indexOf('"box_role":"mitm"');
  const brain = cloudInit.indexOf('"box_role":"gbrain"');
  const agent = cloudInit.indexOf(`-e '{"vm_id":"image-build"}'`);
  assert.ok(brain > 0, "no brain pass");
  // Before the agent pass for the same reason the firewall's is: where two passes touch the same
  // file (the vm-agent unit above all, whose entry point differs by role), the agent's must win.
  assert.ok(mitm < brain && brain < agent, "the brain pass must run after the firewall's and before the agent's");
  // ci_test is what gates off gbrain.yml: every cluster, database, key and config it would make.
  assert.match(cloudInit, /"box_role":"gbrain","ci_test":true/);
});

check("it refuses an image that carries a database, or a brain unit that is live", () => {
  // A cluster in the image would be one database on the plain disk, shared by every box built from it.
  assert.ok(cloudInit.includes("pg_lsclusters --no-header"), "the image is not checked for a Postgres cluster");
  // The nightly timer too: enabled in an image, every box built from it would try to run GBrain.
  for (const unit of ["gbrain", "gbrain-dream.timer", "postgresql@16-gbrain"]) {
    assert.ok(cloudInit.includes(unit), `${unit} is not checked`);
  }
  // Asked after the scrub, like every other inert check.
  assert.ok(cloudInit.indexOf("pg_lsclusters --no-header") > cloudInit.indexOf("=== scrub ==="), "the database check runs before the scrub");
});

check("the private-key sweep steps around the GBrain binary, which carries a PEM header as a literal", () => {
  // Without this every build fails on a published binary, and a check that cries wolf is deleted.
  assert.ok(cloudInit.includes(`-not -path '${GBRAIN_BIN_DIR}/*'`), "the sweep would flag the gbrain binary");
});

check("it installs the firewall packages ci_test skips, after docker exists", () => {
  for (const pkg of ["python3-venv", "dnsmasq", "openssl", "mitmproxy==12.2.2"]) {
    assert.ok(cloudInit.includes(pkg), `missing ${pkg}`);
  }
  // The connector image is pulled with docker, and docker-linux.yml is one of the things ci_test
  // skips — so the pull has to come after the agent pass, not after the firewall one.
  assert.ok(
    cloudInit.indexOf(`-e '{"vm_id":"image-build"}'`) < cloudInit.indexOf("docker pull"),
    "the connector image is pulled before docker is installed",
  );
});

check("the connector digest is the control plane's own, not a retyped copy", () => {
  assert.ok(cloudInit.includes(CONNECTOR_IMAGE_DIGEST), "the baked digest is not the catalogue's");
});

check("it refuses to snapshot a disk where anything firewall-side is live", () => {
  for (const unit of ["controlclaw-mitmproxy", "controlclaw-mitm-agent", "controlclaw-connector", "dnsmasq"]) {
    assert.ok(cloudInit.includes(unit), `${unit} is not checked`);
  }
  // Not ip_forward: Docker turns it on on every agent box, so the build deliberately does not assert
  // it (see the comment in base-image.ts). The masquerade table is what marks a box doing firewall work.
  assert.ok(cloudInit.includes("nft list table ip controlclaw_nat"), "the masquerade table is not checked");
  assert.ok(cloudInit.includes("controlclaw_nat"), "the masquerade table is not checked");
  assert.ok(cloudInit.includes("a firewall-side or vm-agent UFW rule is in the image"), "UFW is not checked");
  assert.ok(cloudInit.includes("(8080|3100|3102|3900|53)"), "the vm-agent's port is not in the UFW check");
});

check("it scrubs the org CA, which is the one thing the firewall pass writes that must never ship", () => {
  assert.ok(cloudInit.includes("rm -rf /opt/controlclaw/mitm/ca"), "the CA is not removed");
  assert.ok(cloudInit.includes("rm -rf /opt/controlclaw/connector"), "the connector keys are not removed");
  // …and proves it, rather than trusting the rm.
  assert.ok(cloudInit.includes("survived the scrub"), "nothing verifies the scrub");
});

check("the connector.env stub is written for the build and deleted before the snapshot", () => {
  // mitmbox.yml's restart handler is not gated by ci_test, and the unit will not start without
  // this EnvironmentFile — so the build writes a stub. connector.yml then creates the REAL one
  // behind an ansible `creates:` guard, which means an image that shipped the stub would leave
  // every firewall built from it with no connector encryption key and no admin token, silently.
  const stub = cloudInit.indexOf("> /etc/controlclaw/connector.env");
  const removed = cloudInit.indexOf("rm -f /etc/controlclaw/connector.env");
  assert.ok(stub > 0, "no stub is written, so the firewall pass cannot finish");
  assert.ok(removed > stub, "the stub is not removed after the build");
  assert.ok(
    cloudInit.includes("/etc/controlclaw/connector.env; do") || cloudInit.includes("/etc/controlclaw/connector.env;"),
    "nothing fails the build if the stub survives",
  );
});

check("it scrubs the identity the build box was given", () => {
  for (const path of [
    "/opt/controlclaw/keys/*",
    "/home/controlclaw/.openclaw",
    "/etc/ssh/ssh_host_*",
    "/etc/machine-id",
    "/home/controlclaw/.chrome",
  ]) {
    assert.ok(cloudInit.includes(path), `${path} is not scrubbed`);
  }
  assert.ok(cloudInit.includes("cloud-init clean"), "cloud-init state is not cleared");
});

check("what the box was built from is not baked, so a half-provisioned box cannot lie about it", () => {
  // provenance is written first in a play precisely so a box that failed halfway can still say
  // where its Ansible came from. Baked, it would answer with the image build's source.
  assert.ok(cloudInit.includes("/etc/controlclaw/provenance"), "provenance is baked into the image");
  assert.ok(cloudInit.includes("/etc/controlclaw/release.json"), "the release record is baked into the image");
});

check("the build's own transcript does not ship inside the image", () => {
  // It is the only account of a failed build, so it is removed at the very END of the scrub — on
  // the failure path nothing reaches that line and the box is kept with the log on it.
  const removed = cloudInit.lastIndexOf("rm -f /var/log/base-image-build.log");
  assert.ok(removed > 0, "the build log is left in the image");
  assert.ok(removed > cloudInit.indexOf("survived the scrub"), "the log is removed before the scrub is verified");
});

check("verify reports every failure at once, not one per build", () => {
  // A build is twenty-odd minutes and a box. Exiting on the first bad check meant finding the
  // problems one build at a time — which is exactly what happened on 2026-09-29, when a single
  // missing package hid eleven unevaluated checks behind it.
  assert.ok(cloudInit.includes("CC_FAILURES"), "failures are not collected");
  assert.ok(cloudInit.includes("=== verify FAILED ==="), "there is no summary of what went wrong");
  // …and it must still be fatal.
  const summary = cloudInit.indexOf("=== verify FAILED ===");
  assert.ok(cloudInit.indexOf("exit 1", summary) > summary, "a failed verify does not stop the build");
});

check("what must be PRESENT is checked before the scrub, what must be INERT after it", () => {
  // The scrub is what makes the firewall's services inert: mitmbox.yml's restart handlers are not
  // gated by ci_test, so both are RUNNING at the end of the firewall pass. Asking before the scrub
  // failed a build that was otherwise fine.
  const present = cloudInit.indexOf('echo "=== verify ==="');
  const scrub = cloudInit.indexOf('echo "=== scrub ==="');
  const inert = cloudInit.indexOf('echo "=== verify (inert) ==="');
  const summary = cloudInit.indexOf("=== verify FAILED ===");
  assert.ok(present > 0 && scrub > present, "the present checks do not run before the scrub");
  assert.ok(inert > scrub, "the inert checks do not run after the scrub");
  assert.ok(summary > inert, "the verdict is reached before the inert checks");
  assert.ok(cloudInit.lastIndexOf("systemctl poweroff") > summary, "the box powers off before the verdict");
});

check("the build log outlives every check, and only a clean run deletes it", () => {
  // On a failure the box is kept and this log is the only account of why.
  const summary = cloudInit.indexOf("=== verify FAILED ===");
  assert.ok(cloudInit.indexOf("rm -f /var/log/base-image-build.log") > summary, "the log is deleted before the verdict");
});

check("the private-key sweep does not cry wolf on a dependency", () => {
  // Anything that PARSES PEM contains the header as a literal. jose is the vm-agent's one runtime
  // dependency and has it in its source, so the sweep matched it in node_modules AND in pnpm's
  // content-addressed store. A check that fails on a dependency is a check somebody deletes.
  for (const path of ["*/node_modules/*", "*/.pnpm/*", "*/pnpm/store/*", "*/mitm/venv/*"]) {
    assert.ok(cloudInit.includes(`-not -path '${path}'`), `${path} is not excluded from the key sweep`);
  }
  // …and it still sweeps the places our own keys live.
  assert.ok(cloudInit.includes("find /opt/controlclaw /home/controlclaw -type f"), "the sweep no longer covers our own paths");
});

check("the private-key sweep steps around the three vm-agent bundles, and only those", () => {
  // Each bundle has a PEM header as a literal: jose's parser in index.js and gbrain.js, the
  // secret pattern of the template runner in cc-runbook.js. A bundle left out fails every build.
  assert.deepEqual([...AGENT_PUBLIC_BUNDLES], ["index.js", "gbrain.js", "cc-runbook.js"]);
  for (const file of AGENT_PUBLIC_BUNDLES) {
    assert.ok(cloudInit.includes(`-not -path '${AGENT_DIST_DIR}/${file}'`), `${file} is not excluded from the key sweep`);
  }
  // Files are excluded by name. The agent folder itself stays inside the sweep.
  const excluded = [...cloudInit.matchAll(/-not -path '(\/opt\/controlclaw\/agent[^']*)'/g)].map((m) => m[1]);
  assert.deepEqual(excluded, AGENT_PUBLIC_BUNDLES.map((file) => `${AGENT_DIST_DIR}/${file}`));
});

check("every bundle the template runner's build ships is in the sweep's exclusion list", () => {
  // The list is compared with the tsup entries, so a second bundle cannot be forgotten. index.js and
  // gbrain.js stay in the list for images built before the TS vm-agent was retired.
  const tsup = readFileSync(fileURLToPath(new URL("../../../../../packages/templates/tsup.config.ts", import.meta.url)), "utf8");
  const entry = /entry:\s*\{([^}]*)\}/.exec(tsup);
  assert.ok(entry, "no entry map in packages/templates/tsup.config.ts");
  const built = [...entry[1].matchAll(/"([^"]+)":/g)].map((m) => `${m[1]}.js`);
  assert.ok(built.length > 0, "no entries were read from the tsup config");
  for (const file of built) assert.ok((AGENT_PUBLIC_BUNDLES as readonly string[]).includes(file), `${file} is not in AGENT_PUBLIC_BUNDLES`);
});

check("ip_forward is not asserted, because Docker owns it", () => {
  // Docker turns it on at daemon start, so every agent box has it on. Asserting 0 only ever failed
  // builds that were fine. The masquerade table and the mitm UFW rules are what actually tell a
  // firewall box from an agent box.
  assert.ok(!cloudInit.includes("ip_forward is on in the image"), "the ip_forward assertion is back");
  assert.ok(cloudInit.includes("controlclaw_nat"), "the masquerade table is no longer checked");
});

check("caddy is installed by the build, because the role's own gate prevents it", () => {
  // main.yml gates the whole caddy.yml include behind `vm_hostname is defined`, and a build passes
  // none — so the image carried no Caddy. docs/ansible/T-95-caddy-install-half.patch is the real
  // fix; this keeps a build working either way.
  assert.ok(cloudInit.includes('apt-get install -y "$CADDY_DEB"'), "caddy is never installed");
  assert.ok(cloudInit.includes("systemctl disable --now caddy"), "the caddy .deb leaves an enabled listener on :80");
});

check("caddy comes from its pinned GitHub .deb, never from the cloudsmith apt source", () => {
  // Cloudsmith signs Caddy's InRelease with an expired subkey (EXPKEYSIG 531A6B20FA058A70), so a
  // box that lists that source fails `apt-get update`.
  assert.ok(
    cloudInit.includes(
      `https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_$CADDY_ARCH.deb`,
    ),
    "the release .deb is not downloaded",
  );
  assert.ok(cloudInit.includes(`amd64) CADDY_SHA512=${CADDY_DEB_SHA512.amd64} ;;`), "the amd64 sha512 is not pinned");
  assert.ok(cloudInit.includes(`arm64) CADDY_SHA512=${CADDY_DEB_SHA512.arm64} ;;`), "the arm64 sha512 is not pinned");
  assert.ok(cloudInit.includes("sha512sum -c -"), "the .deb is installed unverified");
  assert.ok(!cloudInit.includes("dl.cloudsmith.io"), "the cloudsmith source is still added");
  assert.ok(!cloudInit.includes("apt-get install -y caddy"), "caddy is still installed from an apt source");
  assert.ok(cloudInit.includes("rm -f /etc/apt/sources.list.d/caddy-stable.list"), "an older role's source is left in place");
  assert.ok(cloudInit.includes("a cloudsmith apt source is still listed"), "the verify does not look for the source");
  // sha512 before install, install before disable.
  const verify = cloudInit.indexOf("sha512sum -c -");
  const install = cloudInit.indexOf('apt-get install -y "$CADDY_DEB"');
  assert.ok(verify < install && install < cloudInit.indexOf("systemctl disable --now caddy"), "wrong order");
});

check("it stops on the first failure of the BUILD, and only powers off at the end", () => {
  assert.ok(cloudInit.includes("set -euo pipefail"), "a failing step would be ignored");
  // Powering off is the ONLY success signal the orchestrator has, so it must be last and reachable
  // only from the bottom of the script.
  const poweroff = cloudInit.lastIndexOf("systemctl poweroff");
  assert.ok(poweroff > cloudInit.lastIndexOf("OK: scrubbed"), "the box powers off before the scrub is verified");
});

console.log("\nbase image — what a box may then skip (T-98)");

// The fast path is the box asking "was this image built from the commit I am about to run?". The
// answer only exists because the build writes it, and the scrub is a list of things to delete — so
// a marker that is not written, or is deleted along with the rest, turns the whole feature off in
// the one way nobody would notice: every box quietly runs the full role and is merely slower.
check("the build records the ansible commit it actually checked out", () => {
  assert.ok(cloudInit.includes(`cat > ${BASE_IMAGE_MARKER}`), "the base-image marker is never written");
  assert.ok(
    cloudInit.includes("ANSIBLE_COMMIT=${CC_COMMIT}"),
    "the marker does not carry the commit",
  );
  // From the checkout, not from the label the orchestrator will attach: a branch that moved
  // between resolving the tip and pulling it would make the label a guess, and the box compares
  // against this file.
  assert.ok(cloudInit.includes("rev-parse HEAD"), "the commit is not read from the pull checkout");
  const written = cloudInit.indexOf(`cat > ${BASE_IMAGE_MARKER}`);
  assert.ok(written > cloudInit.indexOf("pass 2: box_role=openclaw"), "the marker is written before the role ran");
  assert.ok(written < cloudInit.indexOf("=== scrub ==="), "the marker is written after the scrub deleted the checkout");
});

check("the image never holds a born stamp: no pass writes one, the scrub removes it, and a disk that has one is not snapshotted", () => {
  // A stamp in the image would be every agent's: the role keeps a stamp that is there, so no agent
  // built from the image would ever be new, and what an agent is created with would never apply.
  const scrub = cloudInit.indexOf('echo "=== scrub ==="');
  const inert = cloudInit.indexOf('echo "=== verify (inert) ==="');
  const removed = cloudInit.indexOf("rm -f /etc/controlclaw/born");
  assert.ok(removed > scrub && removed < inert, "the scrub does not remove the born stamp");
  const refused = cloudInit.indexOf('bad "a born stamp is in the image');
  assert.ok(refused > inert, "nothing refuses an image that still has a born stamp, after the scrub");
  assert.ok(cloudInit.slice(inert, refused).includes("[ -e /etc/controlclaw/born ] || [ -L /etc/controlclaw/born ]"), "the check misses a stamp that is a dangling link");
  // The role tells an image build by this id and writes no stamp in one: every pass must carry it.
  const passes = cloudInit.split("\n").map((line) => line.trimStart()).filter((line) => line.startsWith("$PULL -e "));
  assert.equal(passes.length, 3, "the build no longer has three passes: look at each for the born stamp");
  for (const pass of passes) assert.ok(pass.includes('"vm_id":"image-build"'), `a pass is not marked as an image build: ${pass}`);
  // Nothing else in the build writes the file.
  assert.equal(cloudInit.split("/etc/controlclaw/born").length - 1, 3, "the born stamp is named somewhere new in the build: check it is not written");
});

check("the scrub keeps the marker and drops provenance and release", () => {
  assert.ok(
    cloudInit.includes("rm -f /etc/controlclaw/provenance /etc/controlclaw/release.json"),
    "provenance/release are no longer scrubbed",
  );
  // release.json's absence is what makes "have I ever finished a provision?" mean "first boot".
  assert.ok(
    !/rm -[a-z]* [^\n]*\/etc\/controlclaw\/base-image/.test(cloudInit),
    "the scrub deletes the base-image marker",
  );
  assert.ok(cloudInit.includes(`did not survive the scrub`), "nothing checks the marker outlived the scrub");
});

check("the image never holds a runtime marker: the scrub removes them, and a disk that has one is not snapshotted", () => {
  // The build box's Rust vm-agent crash-loops (no keys), and an older role's fallback then marked it:
  // every agent built from that image ran Node for the whole release.
  const scrub = cloudInit.indexOf('echo "=== scrub ==="');
  const inert = cloudInit.indexOf('echo "=== verify (inert) ==="');
  const removed = cloudInit.indexOf(`rm -rf ${RUNTIME_MARKERS_DIR}\n`);
  assert.ok(removed > scrub && removed < inert, "the scrub does not remove the runtime markers");
  assert.ok(cloudInit.indexOf(`[ -e ${RUNTIME_MARKERS_DIR} ] && bad`) > inert, "nothing refuses an image that still has a runtime marker");
});

check("the private-key sweep steps around the pinned Rust release, whose proxy and firewall agent parse PEM", () => {
  assert.ok(cloudInit.includes(`-not -path '${RUST_RELEASE_DIR}/*'`), "the sweep would fail every image that carries cc-proxy or mitm-agent");
});

check("the pinned search plugins are staged outside the agent's home", () => {
  // ~/.openclaw is a bind inside the per-box encrypted container and holds the gateway token, so
  // the image must carry the packages and never the home.
  assert.ok(cloudInit.includes(`cp -a /home/controlclaw/.openclaw/npm/projects ${PRESTAGE_DIR}`), "nothing is staged");
  assert.ok(PRESTAGE_DIR.startsWith("/opt/controlclaw/"), "the stage is not outside the agent's home");
  assert.ok(
    cloudInit.indexOf(`cp -a /home/controlclaw/.openclaw/npm/projects`) < cloudInit.indexOf("rm -rf /home/controlclaw/.openclaw"),
    "the home is scrubbed before the plugins are copied out of it",
  );
  // The sweep for anything key-shaped excludes third-party package trees, and this is one.
  assert.ok(cloudInit.includes(`-not -path '${PRESTAGE_DIR}/*'`), "the private-key sweep would trip on npm packages");
});

check("the build refuses to ship an image the fast path would misread", () => {
  for (const claim of [
    `[ -s ${BASE_IMAGE_MARKER} ] || bad`,
    "redsocks is missing",
    "cryptsetup is missing",
    "clevis-luks is missing",
    "tang is missing",
    "pre-staged OpenClaw plugins are missing",
  ]) {
    assert.ok(cloudInit.includes(claim), `the verify does not check: ${claim}`);
  }
});

check("tang and redsocks are inert in the image", () => {
  // Both ship enabled from their packages, and the image now carries both. tang answers the box's
  // own disk gate and redsocks owns 127.0.0.1:12345; the role starts each one per box.
  const inert = cloudInit.indexOf("=== verify (inert) ===");
  const loop = cloudInit.indexOf("tangd.socket redsocks; do");
  assert.ok(loop > inert, "tangd.socket and redsocks are not checked for being inert");
});

check("the cloud-config fits Hetzner's 32 KiB user_data limit, with a long dev repo URL", () => {
  // Hetzner refuses a server whose user_data is over 32768 bytes (422 "Length must be between 0
  // and 32768"), and a build that cannot start is a cron that never builds an image again.
  for (const ansibleRepo of ["https://github.com/madarco/controlclaw-ansible.git", "https://a-long-quick-tunnel-name-for-dev.trycloudflare.com/"]) {
    const size = Buffer.byteLength(baseImageCloudInit({ ansibleRepo, ansibleBranch: "0123456789abcdef0123456789abcdef01234567" }));
    assert.ok(size <= 32768, `user_data is ${size} bytes`);
  }
});

check("the ship's build: a status page closed before power-off, and the pin passes at the release commit", () => {
  const from = "0123456789abcdef0123456789abcdef01234567";
  const plain = baseImageCloudInit({ ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git", ansibleBranch: from });
  assert.ok(!plain.includes("/run/ccbuild") && !plain.includes("PIN_PULL"), "a build without the options has the ship's additions");
  const s = baseImageCloudInit({
    ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git",
    ansibleBranch: from,
    statusPort: 8790,
    pinWait: { branch: "ship-image", timeoutSeconds: 1800 },
  });
  assert.ok(Buffer.byteLength(s) <= 32768, "user_data is over Hetzner's 32 KiB");
  const pass2 = s.indexOf("=== pass 2: box_role=openclaw ===");
  const wait = s.indexOf("phase wait-pin");
  const pin1 = s.indexOf("=== pin pass 1: box_role=mitm (ci_test)");
  const pin2 = s.indexOf("=== pin pass 2: box_role=openclaw");
  const marker = s.indexOf("=== what this image was built from ===");
  assert.ok(pass2 < wait && wait < pin1 && pin1 < pin2 && pin2 < marker, "the pin passes are not between pass 2 and the marker");
  assert.match(s, /refs\/heads\/ship-image/);
  assert.match(s, /merge-base --is-ancestor "\$CC_FROM" "\$CC_NEW"/);
  // The image is the release commit's: the checkout check compares against it, not the first commit.
  assert.ok(s.includes('[ "$CC_COMMIT" = "$CC_NEW" ]') && !s.includes(`[ "$CC_COMMIT" = "${from}" ]`));
  // Both pin passes are image builds, with the role's identity placeholders.
  for (const line of s.split("\n").map((l) => l.trimStart()).filter((l) => l.startsWith("$PIN_PULL -e "))) {
    assert.ok(line.includes('"vm_id":"image-build"'), line);
  }
  // The page is closed after the inert verify and before power-off, and its rule must be gone.
  const inert = s.indexOf("=== verify (inert) ===");
  const close = s.indexOf("ufw delete allow 8790/tcp");
  const off = s.indexOf("systemctl poweroff");
  assert.ok(inert < close && close < off, "the status page is not closed between the inert verify and power-off");
  assert.match(s, /kill \$CC_ST_PID/);
});

check("Team chat: baked, never enabled, and scrubbed of any chat state", () => {
  const s = baseImageCloudInit({ ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git", ansibleBranch: "main" });
  assert.match(s, /\/usr\/local\/bin\/clickclack version/);
  assert.match(s, /-x \/usr\/local\/bin\/cc-teamchat/);
  assert.match(s, /for unit in [^\n]*\bclickclack\b[^\n]*; do/);
  assert.match(s, /rm -rf \/etc\/clickclack\/env \/var\/lib\/clickclack\/\*/);
  // A literal `$(`, not `\$(`: escaped, the check would always see a non-empty string and fail.
  assert.match(s, /\[ -n "\$\(ls -A \/var\/lib\/clickclack/);
});

check("a build off a branch clones fully, because it may be served over dumb HTTP", () => {
  const prod = baseImageCloudInit({
    ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git",
    ansibleBranch: "main",
  });
  assert.ok(prod.includes('PULL="ansible-pull -U'), "production lost its shallow clone");
  const dev = baseImageCloudInit({ ansibleRepo: "https://tunnel.example/", ansibleBranch: "wip" });
  assert.ok(dev.includes('PULL="ansible-pull --full -U'), "a dev build would fail a shallow clone over dumb HTTP");
});

check("a build pinned to a commit clones fully, because git cannot shallow-clone a sha", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.ok(isCommitRef(sha) && !isCommitRef("main"), "isCommitRef does not tell a sha from a branch");
  const pinned = baseImageCloudInit({
    ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git",
    ansibleBranch: sha,
  });
  assert.ok(pinned.includes(`PULL="ansible-pull --full -U`), "`git clone --branch <sha> --depth 1` is not a thing");
  assert.ok(pinned.includes(`-C ${sha} playbook.yml`), "the build does not pull the pinned commit");
});

console.log("\nbox image — the container build (docs/ops/box-image.md)");
{
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const box = boxImageBuildScript({ ansibleRepo: "https://github.com/madarco/controlclaw-ansible.git", commit: sha, release: "1.57.0" });
  check("pulls the role at the exact commit, with --full", () => {
    assert.ok(box.includes(`PULL="ansible-pull --full -U https://github.com/madarco/controlclaw-ansible.git -C ${sha} playbook.yml -e controlclaw_in_container=true"`));
    assert.ok(box.includes(`[ "$CC_COMMIT" = "${sha}" ] || { echo "FAIL: checkout does not match requested commit"; exit 1; }`));
  });
  check("runs the firewall and agent passes, and no brain pass", () => {
    assert.ok(box.includes('"box_role":"mitm","ci_test":true'));
    assert.ok(box.includes("pass 2: box_role=openclaw"));
    assert.ok(!box.includes("pass 1b"));
  });
  check("the marker names the repo, the release and a container image", () => {
    assert.ok(box.includes("ANSIBLE_REPO=https://github.com/madarco/controlclaw-ansible.git\nRELEASE=1.57.0\nIMAGE=container\n"));
  });
  check("has the same scrub and the same inert checks as the Hetzner image", () => {
    for (const line of ["rm -rf /opt/controlclaw/keys/*", "rm -rf /opt/controlclaw/mitm/ca", "rm -f /etc/ssh/ssh_host_*", ": > /etc/machine-id",
      "a private key survived the scrub", "is enabled in the image", "the masquerade table is in the image"]) {
      assert.ok(box.includes(line), line);
    }
  });
  check("leaves out what a container does not have: Docker, LUKS, the power-off", () => {
    assert.ok(!box.includes("docker pull"));
    assert.ok(!box.includes('have docker "docker is missing"'));
    assert.ok(!box.includes("cryptsetup-bin"));
    assert.ok(!box.includes("systemctl poweroff"));
    assert.ok(box.includes("rm -rf /var/lib/apt/lists/*"));
  });
  check("keeps the brain's inert checks out of the run (a no-op heredoc)", () => {
    const i = box.indexOf(": <<'CC_NO_BRAIN'");
    assert.ok(i > 0 && box.indexOf("\nCC_NO_BRAIN\n", i) > i);
  });
  check("refuses a branch or a version that is not X.Y.Z", () => {
    assert.throws(() => boxImageBuildScript({ ansibleRepo: "r", commit: "main", release: "1.57.0" }));
    assert.throws(() => boxImageBuildScript({ ansibleRepo: "r", commit: sha, release: "v1.57.0" }));
  });
  check("the Hetzner build is not changed by it", () => {
    for (const line of ['have docker "docker is missing"', "systemctl poweroff", "cryptsetup-bin", "pass 1b"]) assert.ok(cloudInit.includes(line), line);
    assert.ok(!cloudInit.includes("IMAGE=container"));
    assert.ok(!cloudInit.includes("CC_NO_BRAIN"));
    assert.ok(!cloudInit.includes("controlclaw_in_container"));
  });
}

console.log("\nbase image — resolving one, with the Hetzner API stubbed");

/**
 * `resolveBaseImage` talks to Hetzner, so the fetch is stubbed. What is being tested is the
 * fallback chain, and every step of it matters: this function is on the path of every box anyone
 * ever creates and must never throw.
 */
async function resolvedWith(images: Record<string, number[]>, env: Record<string, string | undefined>) {
  const realFetch = globalThis.fetch;
  const realToken = process.env.CONTROLCLAW_HCLOUD_TOKEN;
  process.env.CONTROLCLAW_HCLOUD_TOKEN = "stub";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const label = decodeURIComponent(new URL(url).searchParams.get("label_selector") ?? "");
    const ids = images[label] ?? [];
    return new Response(JSON.stringify({ images: ids.map((id) => ({ id, created: "2026-09-29T00:00:00Z", status: "available" })) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    const { resolveBaseImage } = await import("./hetzner");
    return await resolveBaseImage();
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of before) v === undefined ? delete process.env[k] : (process.env[k] = v);
    if (realToken === undefined) delete process.env.CONTROLCLAW_HCLOUD_TOKEN;
    else process.env.CONTROLCLAW_HCLOUD_TOKEN = realToken;
  }
}

async function acheck(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

async function main() {
  await acheck("the newest live snapshot, normally", async () => {
    const got = await resolvedWith({ [BASE_IMAGE_LABEL]: [111] }, { USE_CANDIDATE_BASE_IMAGE: undefined, VERCEL_ENV: undefined });
    assert.equal(got, 111);
  });

  await acheck("the candidate when a dev server asked for one", async () => {
    const got = await resolvedWith(
      { [BASE_IMAGE_LABEL]: [111], [BASE_IMAGE_CANDIDATE_LABEL]: [222] },
      { USE_CANDIDATE_BASE_IMAGE: "true", VERCEL_ENV: undefined },
    );
    assert.equal(got, 222);
  });

  await acheck("a pruned candidate falls back to the live image, not to stock Ubuntu", async () => {
    // The rebuild cron keeps the newest two, so a candidate somebody was trying can simply go away.
    // Dropping that dev server to stock Ubuntu would make every box on it minutes slower for a
    // reason nobody would connect to the label.
    const got = await resolvedWith({ [BASE_IMAGE_LABEL]: [111] }, { USE_CANDIDATE_BASE_IMAGE: "true", VERCEL_ENV: undefined });
    assert.equal(got, 111);
  });

  await acheck("no snapshot at all is stock Ubuntu, never an error", async () => {
    const got = await resolvedWith({}, { USE_CANDIDATE_BASE_IMAGE: undefined, VERCEL_ENV: undefined });
    assert.equal(got, "ubuntu-24.04");
  });

  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
