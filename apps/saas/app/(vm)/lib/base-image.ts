import { CONNECTOR_IMAGE, CONNECTOR_IMAGE_DIGEST } from "@/app/(integrations)/lib/connector-catalog";
import { PROD_ANSIBLE_REPO } from "./ansible-source";
import { isProductionDeployment } from "@/lib/runtime-env";

/**
 * The base image: what it is, how one is built, and which one a new box boots from.
 *
 * A Hetzner snapshot with everything that is identical on every box already installed. It is a
 * CACHE, never a dependency — `ansible-pull` still runs on every boot, so a stale image only costs
 * the time to install whatever drifted, and a missing one only costs the time to install
 * everything (`resolveBaseImage()` falls back to stock Ubuntu).
 *
 * This module is the pure half: label names, the cloud-config a build box runs, and the rules for
 * choosing between images. Everything that talks to Hetzner is in `base-image.server.ts`, so
 * `scripts/build-base-image.ts` and the rebuild cron share one copy of all of it.
 */

/** What production boots from. A verified candidate is promoted when its commit reaches main. */
export const BASE_IMAGE_LABEL = "controlclaw-base";

/**
 * What a build produces. Several control planes can share one Hetzner project, so a build that labelled itself
 * `controlclaw-base` would be picked up by every one of them the moment it became available — before
 * anybody had looked at it.
 */
export const BASE_IMAGE_CANDIDATE_LABEL = "controlclaw-base-candidate";

/**
 * The `controlclaw-ansible` commit an image was built from, so the rebuild cron can tell a fresh
 * image from a stale one without booting anything. Hetzner label values are restricted to
 * `[A-Za-z0-9_.-]`, which a 40-character hex sha satisfies.
 */
export const ANSIBLE_COMMIT_LABEL = "cc-ansible-commit";

/** Persistent promotion history also keeps a rolled-back image from being auto-promoted again. */
export const BASE_IMAGE_PROMOTED_LABEL = "cc-base-promoted-at";
export const BASE_IMAGE_DURATION_LABEL = "cc-base-build-seconds";
export const BASE_IMAGE_STARTED_LABEL = "cc-base-build-started";

export function baseImageDuration(image: { labels: Record<string, string> }): number {
  const duration = Number(image.labels[BASE_IMAGE_DURATION_LABEL]);
  if (duration > 0) return duration;
  const started = Number(image.labels[BASE_IMAGE_STARTED_LABEL]);
  return started > 0 ? Math.max(0, Math.round((Date.now() - started) / 1000)) : 0;
}

export function baseImageOrder(a: { created: string; labels?: Record<string, string> }, b: { created: string; labels?: Record<string, string> }): number {
  const time = (image: typeof a) => Number(image.labels?.[BASE_IMAGE_PROMOTED_LABEL]) || Date.parse(image.created);
  return time(b) - time(a);
}

/** Stock image a box falls back to when there is no snapshot at all. */
export const FALLBACK_IMAGE = "ubuntu-24.04";

/** How many snapshots of one label to keep. The newest is in use; the one behind it is the way back. */
export const KEEP_SNAPSHOTS = 2;

/**
 * Where the build leaves the `controlclaw-ansible` commit it was built from.
 *
 * The box reads it to decide whether this boot may skip installing what the image already has
 * (`roles/controlclaw/tasks/fast-path.yml`). It is a commit id in a public repo and nothing else,
 * and it is the one thing in the image that describes the IMAGE rather than a box — which is why
 * the scrub keeps it where it deletes `provenance` and `release.json`.
 */
export const BASE_IMAGE_MARKER = "/etc/controlclaw/base-image";

/**
 * Where the build leaves the pinned OpenClaw search plugins, already installed.
 *
 * Outside `/home/controlclaw` on purpose: the agent's home is a bind inside the per-box encrypted
 * container and holds the gateway token, so it is scrubbed. This is the published contents of four
 * public npm packages and holds no secret of anybody's.
 */
export const PRESTAGE_DIR = "/opt/controlclaw/prestage/openclaw-npm-projects";

/**
 * Which label a new box boots from.
 *
 * `USE_CANDIDATE_BASE_IMAGE=true` points a deployment at the candidate instead, which is how a dev
 * server tries a new image before the host promotes it. Same blast radius as
 * `DEV_SECURED_ANSIBLE_BRANCH`: ignored on Vercel production, so a stray env var on the production
 * control plane cannot put customers on an unreviewed image.
 */
export function baseImageLabel(): string {
  if (process.env.USE_CANDIDATE_BASE_IMAGE?.trim() !== "true") return BASE_IMAGE_LABEL;
  if (isProductionDeployment()) {
    console.error("USE_CANDIDATE_BASE_IMAGE is set in production or on a self-hosted console — ignoring, booting from " + BASE_IMAGE_LABEL);
    return BASE_IMAGE_LABEL;
  }
  return BASE_IMAGE_CANDIDATE_LABEL;
}

export interface BaseImageBuildOpts {
  /** The ansible repo the build pulls. Production images are built from the production repo. */
  ansibleRepo: string;
  /**
   * What `ansible-pull -C` is given: a branch, or — preferably — the exact commit the snapshot is
   * going to be labelled with.
   *
   * A branch is a moving target and a build takes the best part of an hour. Resolve the tip, label
   * the image with it, and then pull *something else* because the branch moved in between, and the
   * snapshot's `cc-ansible-commit` label is a guess: the rebuild cron compares that label to the
   * tip, sees them agree, and never rebuilds — while every box built from the image compares its
   * own `/etc/controlclaw/base-image` (which records what was really checked out) against the
   * commit it is running and quietly takes the slow path forever. Pinning the ref removes the
   * window rather than detecting it.
   */
  ansibleBranch: string;
  /**
   * For `scripts/ship-release.sh` only (the cron never sets these). A read-only status page on this
   * port: `phase` (one line per phase, with its time) and, when the build stops, `fail.log` (the
   * log's last lines). The box has no SSH (the role turns root login off) and nothing to log in
   * with, so this is how the ship sees a stall in minutes rather than at the 45-minute deadline. It
   * is served from tmpfs, holds no secret (the box has none), and is closed before power-off.
   */
  statusPort?: number;
  /**
   * For `scripts/ship-release.sh` only. After the three passes at `ansibleBranch` (the release's
   * files with the previous Rust pin), wait until `branch` on the same repo moves to a descendant of
   * it (the release commit, which pins the new Rust release once it is on GitHub), then run the two
   * passes that install the Rust binaries (firewall and agent) at that commit. The image is that
   * commit's: the marker names it, and the checkout check compares against it.
   */
  pinWait?: { branch: string; timeoutSeconds: number };
}

/** A 40-character hex sha, as opposed to a branch name. */
export function isCommitRef(ref: string): boolean {
  return /^[0-9a-f]{40}$/.test(ref);
}

/**
 * Where the brain's pinned GBrain binary lives (controlclaw-ansible `gbrain_bin_dir`). A compiled
 * Bun program of about 165 MB, and like every other third-party tree it carries a PEM header as a
 * literal — so the scrub's private-key sweep has to step around it, exactly as it does the venv.
 */
export const GBRAIN_BIN_DIR = "/opt/controlclaw/gbrain";

/**
 * Where the role puts the pinned Rust release (controlclaw-ansible `tasks/rust-runtime.yml`): the
 * vm-agent, the firewall agent, the proxy and cc-migrate, each checked against its sha256 pin. Public
 * release assets, root-owned, never written per box. The proxy and the firewall agent parse PEM, so
 * they carry the header as a literal, and the private-key sweep steps around this folder.
 */
export const RUST_RELEASE_DIR = "/opt/controlclaw/rust";

/**
 * The Node bundles in /opt/controlclaw/agent/dist. A box runs only cc-runbook.js
 * (packages/templates/tsup.config.ts; the agent is the Rust build); index.js and gbrain.js, the
 * retired TS vm-agent, are there only on an image built from a role older than the Rust-only one.
 * They are public build artifacts with every dependency bundled in, and each one contains a PEM
 * header as a literal, so the scrub's private-key sweep steps around these files by name. A test
 * checks that every tsup entry of the template runner is in this list.
 */
export const AGENT_DIST_DIR = "/opt/controlclaw/agent/dist";
export const AGENT_PUBLIC_BUNDLES = ["index.js", "gbrain.js", "cc-runbook.js"] as const;
const AGENT_BUNDLE_EXCLUSIONS = AGENT_PUBLIC_BUNDLES.map((file) => `-not -path '${AGENT_DIST_DIR}/${file}'`).join(" ");

/**
 * The Caddy release the build installs from its GitHub .deb. Must match `caddy_version` and
 * `caddy_deb_sha512` in controlclaw-ansible `roles/controlclaw/defaults/main.yml`. The checksums
 * come from `caddy_<version>_checksums.txt` on the release page.
 */
/**
 * Team chat (controlclaw-ansible `tasks/teamchat.yml`): the firewall pass bakes the pinned ClickClack
 * binary, its account, its root helper and its unit, never enabled. The image must carry all four
 * (present), must come up with no chat database and no public URL in it (scrub, then inert), and
 * `clickclack` joins the units that must be neither enabled nor running.
 *
 * Kept to one line each, with no comments in the generated script: Hetzner caps `user_data` at
 * 32 KiB and this cloud-config was already within 600 bytes of it (`base-image.test.ts` holds the
 * line).
 */
const TEAMCHAT_PRESENT = `[ -x /usr/local/bin/cc-teamchat ] && /usr/local/bin/clickclack version >/dev/null 2>&1 && [ -s /etc/systemd/system/clickclack.service ] && id clickclack >/dev/null 2>&1 || bad "Team chat (clickclack) is not baked"`;
/** When a box was given to its organization (`rust/bins/vm-agent/src/platform/born.rs`). Never in an image. */
export const BORN_STAMP = "/etc/controlclaw/born";
/** The Node fallback's markers (`<unit>.fallback`, `.node-exec`, `.release`). Describe a box, never an image. */
export const RUNTIME_MARKERS_DIR = "/etc/controlclaw/runtime";
const TEAMCHAT_SCRUB = "rm -rf /etc/clickclack/env /var/lib/clickclack/*";
const TEAMCHAT_INERT = `{ [ -e /etc/clickclack/env ] || [ -n "\$(ls -A /var/lib/clickclack 2>/dev/null)" ]; } && bad "Team chat state is in the image"`;

export const CADDY_VERSION = "2.11.4";
export const CADDY_DEB_SHA512 = {
  amd64:
    "1c6f5404f3622e46d401d81f4af59677d46b886229c6694d60fd936b87c72d3bb5d1fcf42b55c8d555769fa75acf434ab618fc7e0df2c79cf8512ee580d38d06",
  arm64:
    "c43c62b7b583b31c682b3c3e1a31cf03759fbab01dcb0fc7d7fc3a5ce1bef43403583e26133920634a730a9fe31dae1386af4d3f9f3fc19fcc2c29ebf19de235",
} as const;

/**
 * The cloud-config a build box runs: bake every role, verify, scrub, and power itself off.
 *
 * **Powering itself off is the success signal, and it is the only one.** The orchestrator never
 * shells into the box — it has no key to do it with, and giving the control plane one would be a
 * new secret on the one path that is supposed to need none. So the box runs the whole thing under
 * `set -euo pipefail`: any failure leaves it running, the orchestrator times out, and nothing is
 * ever snapshotted. A box that reached `poweroff` is a box that passed every check below.
 */
export function baseImageCloudInit(opts: BaseImageBuildOpts): string {
  // The pin wait reports its phases on the status page; without one it has nobody to tell.
  if (opts.pinWait && !opts.statusPort) throw new Error("pinWait needs statusPort");
  return `#cloud-config
package_update: true

packages:
  - git
  - ansible-core

write_files:
  - path: /root/build-base-image.sh
    permissions: '0700'
    content: |
${indent(withoutComments(buildScript(opts)), 6)}

runcmd:
  - /root/build-base-image.sh
`;
}

/**
 * The build script without its comment lines, which is what the box is actually sent.
 *
 * Hetzner caps `user_data` at 32 KiB, and this script, written to be read, had grown to within 600
 * bytes of it: one more check would have made every build a 422 and the rebuild cron a no-op. The
 * comments stay where people read them, in this file; the box never needed them. Lines inside a
 * heredoc are file content, not comments, and are kept as they are. The shebang is kept.
 */
export function withoutComments(script: string): string {
  let heredoc: string | null = null;
  return script
    .split("\n")
    .filter((line, i) => {
      if (heredoc !== null) {
        if (line === heredoc) heredoc = null;
        return true;
      }
      const opens = /<<-?\s*'?([A-Za-z_]+)'?\s*$/.exec(line);
      if (opens) heredoc = opens[1]!;
      return i === 0 || !/^\s*#/.test(line);
    })
    .join("\n");
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? pad + line : line))
    .join("\n");
}

/**
 * The build itself.
 *
 * Two `ansible-pull` passes, because one image now serves both box roles and the firewall is on the
 * critical path for an organization's first agent: it used to install mitmproxy, dnsmasq and the
 * connector image from scratch while the agent waited for it.
 *
 * `--full` in two cases, for one reason each. Off the production repo: `ansible-pull`
 * shallow-clones by default, a shallow clone needs git's smart HTTP, and `--repo`/`--branch` exist
 * so a branch can be tried — including one a box is serving over a tunnel as plain files, where
 * git speaks dumb HTTP and refuses `--depth 1` outright. And whenever the ref is a commit rather
 * than a branch, because `git clone --branch <sha> --depth 1` is not a thing git will do.
 */
function buildScript(opts: BaseImageBuildOpts, box?: BoxImageTarget): string {
  const { ansibleRepo, ansibleBranch, statusPort, pinWait } = opts;
  // The container image (`boxImageBuildScript`): the same build, less what a container leaves out.
  const vm = !box;
  // A phase line for the ship's status page, or nothing when there is no page.
  const phase = (name: string) => (statusPort ? `phase ${name}\n` : "");
  const flags = ansibleRepo === PROD_ANSIBLE_REPO && !isCommitRef(ansibleBranch) ? "" : " --full";
  return `#!/usr/bin/env bash
# Built by apps/saas/app/(vm)/lib/base-image.ts. Do not edit on the box.
set -euo pipefail
exec > >(tee -a /var/log/base-image-build.log) 2>&1
echo "=== base image build starting $(date -u +%FT%TZ) ==="
${statusPort ? statusPageScript(statusPort) : ""}

export DEBIAN_FRONTEND=noninteractive
${vm ? "" : "apt-get update\n"}ansible-galaxy collection install community.docker community.general ansible.posix

PULL="ansible-pull${flags} -U ${ansibleRepo} -C ${ansibleBranch} playbook.yml${vm ? "" : " -e controlclaw_in_container=true"}"

${passesScript("$PULL", phase, vm ? undefined : ["mitm", "agent"])}
${pinWait ? pinWaitScript(ansibleRepo, ansibleBranch, pinWait) : ""}${phase("packages")}
# ---------------------------------------------------------------------------
# What this image was built from, and the two things a box can then skip fetching.
#
# BEFORE THE SCRUB, which deletes /root/.ansible and the agent's home — both of which are read
# here. The commit comes out of the checkout \`ansible-pull\` actually made, not from the label the
# orchestrator will attach: a branch that moved between the two would make the label a guess and
# this the truth, and the box compares against THIS. \`ansible-pull\` puts its checkout at
# ~/.ansible/pull/<hostname>, as root.
# ---------------------------------------------------------------------------
echo "=== what this image was built from ==="
# Globbed rather than named: ansible-pull derives the directory from socket.getfqdn(), so the
# spelling is the host's business, and both passes share the one directory. A build that cannot
# read a commit writes an empty one and the verify below fails the build — better than shipping an
# unlabelled image, which would silently cost every box built from it the full role.
#
# \`|| true\` on both, and it is load-bearing under \`set -euo pipefail\`: an unmatched glob makes
# bash hand \`ls\` the literal pattern, \`ls\` exits 2, \`pipefail\` propagates it out of the
# command substitution, and the script would die HERE — with no verify summary and no FAIL line,
# which is exactly the batched-failure behaviour the rest of this build is built around.
CC_PULL_DIR="\$(ls -d /root/.ansible/pull/*/ 2>/dev/null | head -1 || true)"
CC_COMMIT="\$(git -C "\${CC_PULL_DIR:-/nonexistent}" rev-parse HEAD 2>/dev/null || true)"
${pinWait ? `[ "$CC_COMMIT" = "$CC_NEW" ] || { echo "FAIL: checkout does not match the release commit"; exit 1; }` : isCommitRef(ansibleBranch) ? `[ "$CC_COMMIT" = "${ansibleBranch}" ] || { echo "FAIL: checkout does not match requested commit"; exit 1; }` : ""}
install -d -m 0755 /etc/controlclaw
${box ? `# What this box image can do that older ones cannot, read from what was really installed: the
# console checks it (an image label from it, scripts/box-image/build.sh) before a create that needs
# it. console-private: a console with nothing public (its CA, its relay, .localhost pages), which
# needs the role's console-private.yml and the Rust that reads its settings.
CC_FEATURES=""
CC_RUST_VM_AGENT="\$(ls -d /opt/controlclaw/rust/*/vm-agent 2>/dev/null | head -1 || true)"
if [ -f "\$\{CC_PULL_DIR:-/nonexistent\}roles/controlclaw/tasks/console-private.yml" ] && [ -n "\$CC_RUST_VM_AGENT" ] && grep -qa CC_AGENT_PAGES_CA "\$CC_RUST_VM_AGENT"; then
  CC_FEATURES="console-private"
fi
` : ""}# Deliberately baked, and the ONLY thing in this image that says anything about it. It is a commit
# id: public, in a public repo, and the box reads it to decide whether it may skip an install it
# would otherwise redo (controlclaw-ansible roles/controlclaw/tasks/fast-path.yml). The scrub below
# deletes /etc/controlclaw/provenance and release.json — those describe a BOX and would be a
# confident wrong answer on one; this describes the image and is only ever true of it.
# The vm-agent bundle's hash is of dist/index.js where the role still ships the Node agent, and of
# dist/cc-runbook.js where it does not (fast-path.yml reads whichever its role ships). A role without
# the Node firewall agent leaves MITM_AGENT_SHA256 empty.
cat > ${BASE_IMAGE_MARKER} <<CCIMG
# Written by the base image build (controlclaw apps/saas/app/(vm)/lib/base-image.ts).
# Read by controlclaw-ansible roles/controlclaw/tasks/fast-path.yml.
ANSIBLE_COMMIT=\${CC_COMMIT}
BUILT_AT=\$(date -u +%FT%TZ)
VM_AGENT_SHA256=\$(sha256sum \$(ls /opt/controlclaw/agent/dist/index.js 2>/dev/null || echo /opt/controlclaw/agent/dist/cc-runbook.js) | cut -d ' ' -f1)
MITM_AGENT_SHA256=\$(sha256sum /opt/controlclaw/mitm/agent/dist/index.js 2>/dev/null | cut -d ' ' -f1)
OPENCLAW_PACKAGE_SHA256=\$(sha256sum /usr/lib/node_modules/openclaw/package.json | cut -d ' ' -f1)
${box ? `ANSIBLE_REPO=${ansibleRepo}\nRELEASE=${box.release}\nIMAGE=container\nFEATURES=\${CC_FEATURES}\n` : ""}CCIMG
chmod 0444 ${BASE_IMAGE_MARKER}

# The four pinned web-search plugins, already installed.
#
# \`openclaw plugins install\` costs ~18s per package and it is not the download: it is OpenClaw's
# own resolve, integrity check and per-plugin npm install (measured on a real box 2026-09-29 — 73s
# for the four, a quarter of the whole provision, and a warm npm cache changed nothing). An
# installed plugin is one self-contained directory under ~/.openclaw/npm/projects, and OpenClaw
# discovers and enables it from that directory alone.
#
# It is staged OUTSIDE the home on purpose. ~/.openclaw is a bind inside the per-box encrypted
# container, it holds the gateway token, and the scrub deletes it — so the image must not carry
# the home, only the published contents of four public npm packages, which hold no secret of
# anybody's. openclaw-search.yml copies them back in on a first boot and then asks OpenClaw what
# it really has; a stage that is stale or broken costs the 73s it was meant to save and nothing
# else.
echo "=== pre-stage the pinned OpenClaw plugins ==="
rm -rf ${PRESTAGE_DIR}
install -d -m 0755 "\$(dirname ${PRESTAGE_DIR})"
if [ -d /home/controlclaw/.openclaw/npm/projects ]; then
  cp -a /home/controlclaw/.openclaw/npm/projects ${PRESTAGE_DIR}
  chown -R root:root ${PRESTAGE_DIR}
  chmod -R a+rX ${PRESTAGE_DIR}
fi

# The firewall packages ci_test skipped, which are the ones worth caching: a venv, a 40 MB pip
# install, an apt package that pulls in a resolver, and a container image.
#
# AFTER pass 2, not after pass 1: ci_test also skips docker-linux.yml, so during pass 1 there is no
# docker to pull the connector image with. This list is a bounded duplicate of
# tasks/mitmbox.yml and tasks/connector.yml and is allowed to drift — a missing entry is installed
# at boot exactly as it is today, because the image is a cache. The connector digest is NOT retyped:
# it comes from the control plane's own connector catalogue, which the role is already required to
# match.
echo "=== the packages the role gates skip ==="
# Caddy, which the AGENT role wants and the role cannot install here.
#
# caddy.yml says in its own header that "the install half runs always (so the base image carries
# the package); the config half needs vm_hostname" — and it has a task that stops and disables the
# unit when vm_hostname is not defined, whose comment reads "an image build must not leave a
# listener behind". But main.yml gates the whole include behind "vm_hostname is defined", and a
# build passes no hostname, so none of that ever runs and the image carries no Caddy at all. The
# gate defeats the file it gates. docs/ansible/T-95-caddy-install-half.patch is the one-line fix;
# this stays regardless, because it is the same bargain as the packages below — a bounded duplicate
# whose only cost, if it drifts, is that a box installs Caddy at boot as it does today.
#
# Installing the package is exactly the state the image wants: the binary present, no Caddyfile,
# nothing enabled. The .deb ships an ENABLED unit serving a static site on :80, so it is disabled
# here; the verify above refuses an image where it is not.
#
# The .deb comes from Caddy's GitHub release, pinned by version and sha512, as tasks/caddy.yml does
# it. Not from Caddy's cloudsmith apt repository: its InRelease is signed with an expired subkey
# (EXPKEYSIG 531A6B20FA058A70), so \`apt-get update\` fails on any box that lists that source. An
# older role commit may still have added the source in pass 2, so it is removed first, and the
# verify fails an image that still has it.
rm -f /etc/apt/sources.list.d/caddy-stable.list \\
      /usr/share/keyrings/caddy-stable-archive-keyring.gpg \\
      /usr/share/keyrings/caddy-stable-archive-keyring.asc
apt-get update
CADDY_ARCH="\$(dpkg --print-architecture)"
case "\$CADDY_ARCH" in
  amd64) CADDY_SHA512=${CADDY_DEB_SHA512.amd64} ;;
  arm64) CADDY_SHA512=${CADDY_DEB_SHA512.arm64} ;;
  *) echo "no pinned caddy .deb for \$CADDY_ARCH"; exit 1 ;;
esac
CADDY_DEB="/tmp/caddy_${CADDY_VERSION}_linux_\$CADDY_ARCH.deb"
curl -fsSL -o "\$CADDY_DEB" "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_\$CADDY_ARCH.deb"
echo "\$CADDY_SHA512  \$CADDY_DEB" | sha512sum -c -
apt-get install -y "\$CADDY_DEB"
rm -f "\$CADDY_DEB"
systemctl disable --now caddy 2>/dev/null || true

apt-get install -y python3-venv python3-pip openssl
# redsocks is the agent side of the transparent egress redirect. openclaw-egress.yml installs it,
# and that file is skipped in both passes above — it has no mitm box to point at during a build —
# so without this line it is the one apt package every agent still fetched at boot.
apt-get install -y redsocks || true
# The disk-encryption packages. The role installs these only when \`disk_encryption\` is set, which
# a build deliberately does not set: the container, its keyslots and its passphrase are per box and
# nothing about them is baked here. These are just the binaries that open one.
# \`|| true\` for the same reason dnsmasq has it: the verify below is the judge of whether they are
# really there, and a postinst that trips must not end a twenty-minute build.
${vm ? `apt-get install -y cryptsetup-bin clevis clevis-luks tang jose || true
# tang ships an enabled socket unit. This image must not serve one; the role configures and starts
# it per box, on its own port, from inside the container.
systemctl disable --now tangd.socket 2>/dev/null || true
` : ""}systemctl disable --now redsocks 2>/dev/null || true
# dnsmasq gets a line of its own, and a tolerant one. Its postinst starts the daemon, and on a box
# where something already holds :53 that start fails and dpkg reports an error — which would end a
# twenty-minute build over a package that is, in fact, installed. The verify below is the judge of
# whether it is really there; the firewall role configures and starts it per box.
apt-get install -y dnsmasq || true
# Whatever happened above, this image must not ship a listener on :53.
systemctl disable --now dnsmasq 2>/dev/null || true
# mitmproxy only for a role that still installs it (the Node fallback's proxy). A role that runs
# only the Rust proxy deletes the venv, so an image from it must not carry one.
CC_MITMPROXY=0
grep -rqs 'mitmproxy==' "\${CC_PULL_DIR:-/nonexistent}roles/" && CC_MITMPROXY=1
if [ "\$CC_MITMPROXY" = 1 ]; then
  python3 -m venv /opt/controlclaw/mitm/venv
  /opt/controlclaw/mitm/venv/bin/pip install --no-input mitmproxy==12.2.2
fi
${vm ? `docker pull ${CONNECTOR_IMAGE.split(":")[0]}@${CONNECTOR_IMAGE_DIGEST}
` : ""}
${verifyPresentScript(vm)}

${scrubScript(vm)}

${verifyInertScript(vm)}
${statusPort ? statusPageCloseScript(statusPort) : ""}
${vm ? `echo "=== base image build finished $(date -u +%FT%TZ) — powering off ==="
# Flush first: Hetzner snapshots the disk, and ext4 delayed allocation will happily leave a file
# that was written seconds ago zero-length with its metadata intact.
sync
systemctl poweroff
` : `echo "=== box image build finished $(date -u +%FT%TZ) ==="
`}`;
}

/** The container image's own settings (`boxImageBuildScript`). */
export interface BoxImageTarget {
  /** The release the image is tagged with, written into the marker as `RELEASE`. */
  release: string;
}

/**
 * The build of the box container image (`ghcr.io/madarco/controlclaw-box:<release>`), run inside a
 * systemd container started from `scripts/box-image/Dockerfile` with the box profile, by
 * `scripts/box-image/build.sh`, which then commits the container (docs/ops/box-image.md).
 *
 * The Hetzner build, with what a container leaves out (controlclaw-ansible
 * `controlclaw_in_container`): no brain pass (Docker hosts run agents and firewalls), no disk
 * encryption packages, no Docker and so no connector image, no status page and no power-off (the
 * build script stops the container and commits it). The marker also names the repo and the release,
 * which `cc-first-boot` and the role's fast path read. The same checks and the same scrub.
 */
export function boxImageBuildScript(opts: { ansibleRepo: string; commit: string; release: string }): string {
  if (!isCommitRef(opts.commit)) throw new Error("a box image is built from a full commit sha");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(opts.release)) throw new Error("a box image's release is a version like 1.57.0");
  return buildScript({ ansibleRepo: opts.ansibleRepo, ansibleBranch: opts.commit }, { release: opts.release });
}

/** The extra vars of the three passes: the image build's, the ship's pin passes' and the canary's. */
const PASS_MITM = '{"vm_id":"image-build","org_id":"image-build","controlclaw_url":"https://image-build.invalid","saas_public_key":"image-build","box_role":"mitm","ci_test":true}';
const PASS_GBRAIN = '{"vm_id":"image-build","box_role":"gbrain","ci_test":true}';
const PASS_AGENT = '{"vm_id":"image-build"}';

/**
 * The role's passes, as the image build runs them, and as the ship's pin passes and canary run them
 * again: one place, so a pass or a stub added for the image is run by both. The notes, from the build:
 *
 * Pass 1: the firewall role, with ci_test=true.
 *
 * ci_test is the role's own "install it, do not wire it up" switch, and what it gates off is
 * exactly what must never be baked onto an agent box: net.ipv4.ip_forward, the nft masquerade
 * table, every mitm UFW rule, the dnsmasq config, and "Enable and start mitm services". What still
 * runs is what we want cached: the mitm directories, the mitmproxy addon, the mitm-agent bundle and
 * both unit files — inert until something enables them, and nothing here does.
 *
 * The identity vars are throwaway. mitmbox.yml asserts they are present before it writes anything,
 * and everything it derives from them is destroyed by the scrub below.
 * mitmbox.yml notifies a "restart controlclaw-mitm-agent" handler when it deploys the bundle, and
 * handlers are not gated by ci_test. The unit has EnvironmentFile=/etc/controlclaw/connector.env,
 * which connector.yml writes and which ci_test skips — so systemd refuses to start it
 * ("Result: resources") and the whole pass fails. A stub is enough to let the handler through.
 *
 * THE SCRUB MUST DELETE IT, and checks that it did. connector.yml writes the real file behind an
 * ansible 'creates:' guard, so an image that shipped this stub would leave every firewall ever built
 * from it with no connector encryption key and no admin token, silently.
 * Pass 1b: the brain role, with ci_test=true (docs/plans/gbrain.md §3).
 *
 * What it leaves is packages and files: Postgres and pgvector, the pinned GBrain binary, its
 * service account and its unit, NOT enabled. ci_test gates off gbrain.yml entirely, which is every
 * step that makes a cluster, a database, a key or a config — those only ever happen inside a real
 * brain's encrypted container. The role also tells postgresql-common not to make its default
 * cluster, so installing Postgres here leaves no database at all; the inert check below proves it.
 *
 * Every box built from this image therefore carries Postgres and a 165 MB binary it will never run.
 * That is the price of one image rather than three, and it is disk, not memory: nothing is enabled.
 * Pass 2: the agent role, for real. Second, so that where the two passes touch the same thing —
 * Caddy, UFW, the trust store — the agent's state is what survives into the image.
 */
function passesScript(pull: string, phase: (name: string) => string, which: Array<"mitm" | "gbrain" | "agent"> = ["mitm", "gbrain", "agent"], tag = ""): string {
  const parts: string[] = [`install -d -m 0755 /etc/controlclaw
: > /etc/controlclaw/connector.env
chmod 0600 /etc/controlclaw/connector.env
`];
  if (which.includes("mitm")) parts.push(`${phase("pass-1")}echo "=== ${tag}pass 1: box_role=mitm (ci_test) ==="
${pull} -e '${PASS_MITM}'
`);
  if (which.includes("gbrain")) parts.push(`${phase("pass-1b")}echo "=== ${tag}pass 1b: box_role=gbrain (ci_test) ==="
${pull} -e '${PASS_GBRAIN}'
`);
  if (which.includes("agent")) parts.push(`${phase("pass-2")}echo "=== ${tag}pass 2: box_role=openclaw ==="
${pull} -e '${PASS_AGENT}'
`);
  return parts.join("\n");
}

/**
 * The ship's status page (`statusPort`): `phase` lines, `last.log` (the log's tail when the phase
 * started: the slowest tasks of the pass that ended), and, if the script stops, `fail.log`, served
 * read-only from tmpfs. UFW is turned on by the role during the passes, so the port is
 * opened again after each phase starts; a page that does not answer for a while is a pass in
 * progress, which the ship's per-phase deadline covers.
 */
function statusPageScript(port: number, log = "/var/log/base-image-build.log"): string {
  return `CC_ST=/run/ccbuild
mkdir -p \$CC_ST
phase() { tail -n 40 ${log} > \$CC_ST/last.log 2>/dev/null || true; echo "\$(date -u +%s) \$*" >> \$CC_ST/phase; echo "=== phase \$* ==="; ufw allow ${port}/tcp >/dev/null 2>&1 || true; }
(cd \$CC_ST && exec python3 -m http.server ${port} --bind 0.0.0.0 >/dev/null 2>&1) &
CC_ST_PID=\$!
trap 'rc=\$?; if [ \$rc != 0 ]; then tail -n 80 ${log} > \$CC_ST/fail.log; phase "FAIL rc=\$rc"; fi' EXIT
phase start`;
}

/** Close the status page before power-off: no rule for it may be in the image, and nothing listening. */
function statusPageCloseScript(port: number): string {
  return `phase poweroff
sleep 20
kill \$CC_ST_PID 2>/dev/null || true
ufw delete allow ${port}/tcp >/dev/null 2>&1 || true
ufw status 2>/dev/null | grep -qE '(^| )${port}(/| )' && { echo "FAIL: the status page's UFW rule is still there"; exit 1; }
`;
}

/**
 * The ship's canary (`scripts/ship-release.sh`): a server made from the new candidate image runs the
 * image build's three passes at the release commit, as a new box would, and says `done` on its status
 * page. It proves the image boots and the role converges on it. The ship deletes it after; it is
 * never snapshotted.
 */
export function canaryCloudInit(opts: { ansibleRepo: string; commit: string; statusPort: number; full?: boolean }): string {
  const { ansibleRepo, commit, statusPort, full } = opts;
  if (!isCommitRef(commit)) throw new Error("the canary runs a commit, not a branch");
  // By default a boot check (about a minute): the image starts on the smallest type, and it is the
  // release commit's, with its Rust binaries. `full` runs the role's passes too (15 minutes on a cx23).
  const passes = full
    ? `export DEBIAN_FRONTEND=noninteractive
ansible-galaxy collection install community.docker community.general ansible.posix
PULL="ansible-pull --full -U ${ansibleRepo} -C ${commit} playbook.yml"
${passesScript("$PULL", (name) => `phase ${name}\n`)}CC_PULL_DIR="\$(ls -d /root/.ansible/pull/*/ 2>/dev/null | head -1 || true)"
[ "\$(git -C "\$CC_PULL_DIR" rev-parse HEAD)" = "${commit}" ] || { echo "FAIL: the canary's checkout is not ${commit}"; exit 1; }
`
    : "";
  const script = `#!/usr/bin/env bash
set -euo pipefail
exec > >(tee -a /var/log/canary.log) 2>&1
${statusPageScript(statusPort, "/var/log/canary.log")}
grep -qx "ANSIBLE_COMMIT=${commit}" ${BASE_IMAGE_MARKER} || { echo "FAIL: ${BASE_IMAGE_MARKER} does not name ${commit}"; exit 1; }
for b in vm-agent mitm-agent cc-proxy cc-migrate; do ls ${RUST_RELEASE_DIR}/*/\$b >/dev/null 2>&1 || { echo "FAIL: no \$b in ${RUST_RELEASE_DIR}"; exit 1; }; done
${passes}phase done
`;
  return `#cloud-config
write_files:
  - path: /root/canary.sh
    permissions: '0700'
    content: |
${indent(script, 6)}

runcmd:
  - /root/canary.sh
`;
}

/**
 * The ship's overlap (`pinWait`): wait for the release commit on the branch, then run the two passes
 * that install the Rust binaries at it. The gbrain pass installs none, so it is not run again. A role
 * that tags its Rust tasks `cc-rust` (main.yml) runs only those (seconds, not minutes); either way the
 * three units must then run the release's pinned version.
 */
function pinWaitScript(repo: string, from: string, wait: { branch: string; timeoutSeconds: number }): string {
  return `phase wait-pin
CC_FROM=${from}
CC_T0=\$(date +%s)
CC_NEW=""
while :; do
  CC_NEW="\$(git ls-remote ${repo} refs/heads/${wait.branch} 2>/dev/null | cut -f1 || true)"
  [ -n "\$CC_NEW" ] && [ "\$CC_NEW" != "\$CC_FROM" ] && break
  [ \$(( \$(date +%s) - CC_T0 )) -lt ${wait.timeoutSeconds} ] || { echo "FAIL: ${wait.branch} did not move past \$CC_FROM in ${wait.timeoutSeconds}s"; exit 1; }
  sleep 10
done
CC_PULL_DIR="\$(ls -d /root/.ansible/pull/*/ 2>/dev/null | head -1 || true)"
for i in 1 2 3 4 5; do git -C "\$CC_PULL_DIR" fetch -q origin "\$CC_NEW" && break; sleep 10; done
git -C "\$CC_PULL_DIR" merge-base --is-ancestor "\$CC_FROM" "\$CC_NEW" || { echo "FAIL: \$CC_NEW is not a descendant of \$CC_FROM"; exit 1; }
phase "pin \$CC_NEW"
CC_TAGS=""
[ "\$(git -C "\$CC_PULL_DIR" show "\$CC_NEW:roles/controlclaw/tasks/main.yml" | grep -c "tags: \\[cc-rust\\]" || true)" -gt 0 ] && CC_TAGS="--tags cc-rust"
PIN_PULL="ansible-pull --full -U ${repo} -C \$CC_NEW playbook.yml \$CC_TAGS"
${passesScript("$PIN_PULL", () => "", ["mitm", "agent"], "pin ")}
CC_VER="\$(git -C "\$CC_PULL_DIR" show "\$CC_NEW:roles/controlclaw/vars/rust_release.yml" | sed -n 's/^  version: "\\(.*\\)"\$/\\1/p')"
for u in controlclaw-agent controlclaw-mitm-agent controlclaw-mitmproxy; do
  grep -q "^ExecStart=${RUST_RELEASE_DIR}/\$CC_VER/" /etc/systemd/system/\$u.service || { echo "FAIL: \$u does not run Rust \$CC_VER after the pin passes"; exit 1; }
done
`;
}

/**
 * Everything that must be true before this disk is allowed to become an image.
 *
 * A broken image is worse than no image: every box built from it inherits the problem, and
 * `ansible-pull` may not notice a half-installed package. The firewall-side half is new with the
 * single image — the agent-side half is what the build has always checked.
 */
/**
 * Everything that must be PRESENT before this disk is allowed to become an image.
 *
 * A broken image is worse than no image: every box built from it inherits the problem, and
 * `ansible-pull` may not notice a half-installed package. The firewall-side half is new with the
 * single image — the agent-side half is what the build has always checked.
 *
 * Only presence. Whether anything is INERT is asked after the scrub, by `verifyInertScript`,
 * because the scrub is the thing that makes it inert.
 */
function verifyPresentScript(vm = true): string {
  return `# ---------------------------------------------------------------------------
echo "=== verify ==="
# Every check records its verdict and the run carries on, instead of exiting on the first one.
# A build is twenty-odd minutes and a box, so discovering the problems one per build is the
# difference between fixing an image this morning and fixing it this week. It paid for itself the
# first time it ran: three failures in one build instead of three builds.
CC_FAILURES=""
bad() { echo "FAIL: \$1"; CC_FAILURES="\$CC_FAILURES\n  - \$1"; }
have() { command -v "\$1" >/dev/null 2>&1 || bad "\$2"; }

# --- the agent role ---
node --version | grep -qE '^v(2[4-9]|[3-9][0-9])\\.' || bad "node is too old: \$(node --version)"
have openclaw "openclaw is not installed"
openclaw --version >/dev/null 2>&1 || bad "openclaw does not run"
${vm ? `have docker "docker is missing"
` : ""}have caddy "caddy is missing"
have google-chrome-stable "google-chrome-stable is missing"
[ -s /etc/systemd/system/browser-stream.service ] || bad "the browser-stream unit is missing"
[ -x /usr/local/bin/browser-stream.sh ] || bad "browser-stream.sh is missing"
[ -u /opt/google/chrome/chrome-sandbox ] || bad "chrome-sandbox lost its setuid bit"
[ -f /etc/apparmor.d/google-chrome-stable ] || bad "Chrome's AppArmor profile is not installed"
# Enabled HERE, disabled by the scrub below: what this proves is that the role got far enough to
# configure them, which is the difference between a good image and a half-built one.
systemctl is-enabled openclaw >/dev/null 2>&1 || bad "the openclaw unit is not enabled"
systemctl is-enabled controlclaw-agent >/dev/null 2>&1 || bad "the vm-agent unit is not enabled"
# Without a hostname the role leaves Caddy stopped and disabled; a listener in the image would
# claim :80 before ansible-pull configures the real site.
[ "\$(systemctl is-enabled caddy 2>/dev/null)" = "disabled" ] || bad "the caddy unit should be disabled in the image"
# Caddy's cloudsmith apt source signs with an expired key: an image that lists it fails apt-get update.
! grep -rqs cloudsmith /etc/apt/sources.list /etc/apt/sources.list.d || bad "a cloudsmith apt source is still listed"
! ls /usr/share/keyrings/caddy-stable-archive-keyring.* >/dev/null 2>&1 || bad "the cloudsmith caddy keyring is still in the image"
id controlclaw >/dev/null 2>&1 || bad "the controlclaw user is missing"

# --- the firewall role: present ---
if [ "\$CC_MITMPROXY" = 1 ]; then
  [ -x /opt/controlclaw/mitm/venv/bin/mitmdump ] || bad "the mitmproxy venv is missing"
  /opt/controlclaw/mitm/venv/bin/mitmdump --version >/dev/null 2>&1 || bad "mitmdump does not run"
fi
have dnsmasq "dnsmasq is missing"
have openssl "openssl is missing"
[ -s /etc/systemd/system/controlclaw-mitmproxy.service ] || bad "the mitmproxy unit is missing"
[ -s /etc/systemd/system/controlclaw-mitm-agent.service ] || bad "the mitm-agent unit is missing"
${vm ? `docker image inspect ${CONNECTOR_IMAGE.split(":")[0]}@${CONNECTOR_IMAGE_DIGEST} >/dev/null 2>&1 \\
  || bad "the pinned connector image was not baked"

# --- the brain role: present ---
[ -x /usr/lib/postgresql/16/bin/postgres ] || bad "Postgres 16 is missing"
[ -f /usr/share/postgresql/16/extension/vector.control ] || bad "pgvector is missing"
[ -x /usr/local/bin/gbrain ] || bad "the gbrain binary is missing"
/usr/local/bin/gbrain --version >/dev/null 2>&1 || bad "gbrain does not run"
${TEAMCHAT_PRESENT}
[ -s /etc/systemd/system/gbrain.service ] || bad "the gbrain unit is missing"
id gbrain >/dev/null 2>&1 || bad "the gbrain user is missing"
` : `${TEAMCHAT_PRESENT}
`}
# --- what the first-boot fast path stands on ---
# Each of these is something the role will SKIP installing on a box built from this image, so a
# missing one has to fail the build rather than become a box that quietly lacks it. (The box looks
# again for itself before skipping anything; this is the earlier, louder half of the same rule.)
[ -s ${BASE_IMAGE_MARKER} ] || bad "${BASE_IMAGE_MARKER} was not written"
grep -qE '^ANSIBLE_COMMIT=[0-9a-f]{40}\$' ${BASE_IMAGE_MARKER} \\
  || bad "${BASE_IMAGE_MARKER} does not name a 40-character commit"
have redsocks "redsocks is missing (the agent's egress redirect would install it at boot)"
${vm ? `have cryptsetup "cryptsetup is missing"
have clevis "clevis is missing"
have jose "jose is missing"
[ -x /usr/bin/clevis-luks-bind ] || bad "clevis-luks is missing"
[ -x /usr/libexec/tangd ] || bad "tang is missing"
` : ""}# The four pinned search plugins, staged where the scrub will not reach them. Counted rather than
# merely present: an empty directory passes a \`-d\` test and buys a box nothing.
[ "\$(find ${PRESTAGE_DIR} -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l)" -ge 4 ] \\
  || bad "the pre-staged OpenClaw plugins are missing or incomplete: \$(ls ${PRESTAGE_DIR} 2>&1 | tr '\\n' ' ')"`;
}

/**
 * Everything that must be INERT once the scrub has run — the whole safety argument for one image
 * rather than two.
 *
 * AFTER the scrub, and that is the point. mitmbox.yml notifies `restart controlclaw-mitmproxy` and
 * `restart controlclaw-mitm-agent` when it deploys their files, and handlers are not gated by
 * `ci_test` — so both are RUNNING at the end of the firewall pass even though "Enable and start
 * mitm services" was correctly skipped. The scrub stops and disables them. Asking before the scrub
 * asked the wrong question at the wrong time and failed a build that was otherwise fine.
 */
function verifyInertScript(vm = true): string {
  return `# ---------------------------------------------------------------------------
echo "=== verify (inert) ==="
# --- the firewall role: INERT ---
# The whole safety argument for one image rather than two. An agent box built from this snapshot
# carries the firewall's binaries, and not one of them may be enabled, running, or holding a port.
# tangd.socket and redsocks both ship ENABLED from their packages, and this image now carries both.
# tang answers /adv — the box's own disk gate — and redsocks owns 127.0.0.1:12345; the role
# configures and starts each one per box. Neither may be listening in the image.
for unit in controlclaw-mitmproxy controlclaw-mitm-agent controlclaw-connector clickclack dnsmasq tangd.socket redsocks; do
  state="\$(systemctl is-enabled "\$unit" 2>/dev/null || true)"
  case "\$state" in
    enabled|enabled-runtime) bad "\$unit is enabled in the image" ;;
  esac
  systemctl is-active --quiet "\$unit" && bad "\$unit is running in the image"
done
# NOT ip_forward. Docker turns it on at daemon start and every agent box therefore has it on —
# the firewall role's own sysctl task was correctly skipped here (ci_test), and /etc/sysctl.conf
# still has the line commented out, so nothing about it is persisted into the image. Asserting 0
# only ever failed builds that were fine. What actually distinguishes a box doing firewall work is
# the masquerade table and the mitm UFW rules, and those are checked.
nft list table ip controlclaw_nat >/dev/null 2>&1 && bad "the masquerade table is in the image"
${TEAMCHAT_INERT}
[ -e /etc/dnsmasq.d/controlclaw.conf ] && bad "a dnsmasq config for the private net is in the image"
# No born stamp, as a file, a link or a folder: a box gets its own at its first provisioning.
{ [ -e ${BORN_STAMP} ] || [ -L ${BORN_STAMP} ]; } && bad "a born stamp is in the image: no agent built from it would ever be new"
# No runtime markers: a fallback marker in the image puts every box built from it on Node.
[ -e ${RUNTIME_MARKERS_DIR} ] && bad "runtime markers are in the image: \$(ls -A ${RUNTIME_MARKERS_DIR} 2>&1 | tr '\\n' ' ')"
# Kept by the scrub on purpose, and therefore worth checking it still is: without the marker every
# box built from this image runs the full role, which is only slow — but silently slow.
[ -s ${BASE_IMAGE_MARKER} ] || bad "${BASE_IMAGE_MARKER} did not survive the scrub"
[ -d ${PRESTAGE_DIR} ] || bad "${PRESTAGE_DIR} did not survive the scrub"
# 3102 is the vm-agent's, loopback-only like 3100 before it (docs/ops/t-vmagent-port-3102.md).
ufw status 2>/dev/null | grep -qE '(^| )(8080|3100|3102|3900|53)(/| )' && bad "a firewall-side or vm-agent UFW rule is in the image"

${vm ? "" : "# (no brain pass in a container image)\n: <<'CC_NO_BRAIN'\n"}# --- the brain role: INERT ---
# No database at all: a cluster in the image would be one database shared by every box built from
# it, on the plain disk. The brain makes its own inside its container.
[ -z "\$(pg_lsclusters --no-header 2>/dev/null)" ] || bad "a Postgres cluster is in the image: \$(pg_lsclusters --no-header 2>/dev/null | tr '\\n' ' ')"
for unit in gbrain gbrain-dream.timer postgresql@16-gbrain; do
  state="\$(systemctl is-enabled "\$unit" 2>/dev/null || true)"
  case "\$state" in
    enabled|enabled-runtime) bad "\$unit is enabled in the image" ;;
  esac
  systemctl is-active --quiet "\$unit" && bad "\$unit is running in the image"
done
ss -lntH '( sport = :5432 or sport = :3130 )' 2>/dev/null | grep -q . && bad "something is listening on the brain's ports in the image"
${vm ? "" : "CC_NO_BRAIN\n"}
# One place where everything that went wrong is listed, and the only exit that matters. Every check
# in this build — present, scrubbed, inert — lands here, so one run names every problem.
if [ -n "\$CC_FAILURES" ]; then
  echo "=== verify FAILED ==="
  printf '%b\\n' "\$CC_FAILURES"
  exit 1
fi

# The build's own transcript, deleted LAST and only on the path where nothing went wrong. On a
# failure the box is kept and this log is the only account of why, so it has to outlive every check
# above it.
rm -f /var/log/base-image-build.log

echo "OK: node \$(node --version), \$(openclaw --version | head -1)"`;
}

/**
 * The security-critical step. One image serves every customer AND both roles, so anything left here
 * is copied onto every box ControlClaw ever creates.
 */

function scrubScript(vm = true): string {
  return `# ---------------------------------------------------------------------------
echo "=== scrub ==="
systemctl stop openclaw controlclaw-agent browser-stream controlclaw-mitmproxy controlclaw-mitm-agent dnsmasq 2>/dev/null || true
# Disabled in the image, enabled again by the role once it has written their config. Left enabled
# they start before ansible-pull has supplied anything: openclaw refuses to start without
# gateway.mode, the vm-agent exits without saas_public_key.pem, and browser-stream — which needs no
# config — would happily come up before the Caddyfile that gates its noVNC port, before the egress
# lockdown, and before the org CA is in Chrome's NSS store.
systemctl disable openclaw controlclaw-agent browser-stream 2>/dev/null || true
# The firewall's three. mitmbox.yml enables them on a real firewall box; on this image they must be
# inert, and on an agent box they must stay that way forever.
systemctl disable controlclaw-mitmproxy controlclaw-mitm-agent controlclaw-connector clickclack dnsmasq 2>/dev/null || true

# Per-box identity: EdDSA keypairs, the vm id, callback URLs, the bootstrap token. Both roles write
# here, so this one line covers the firewall's copy as well as the agent's.
rm -rf /opt/controlclaw/keys/*
# THE ORG CA. mitmbox.yml generates one whether or not ci_test is set, and it is the single worst
# thing this image could carry: every organization's agents would trust a certificate authority
# whose private key shipped in a public snapshot. cc-generate-ca regenerates it per box.
rm -rf /opt/controlclaw/mitm/ca /opt/controlclaw/mitm/conf /opt/controlclaw/mitm/run
# The connector's generated keys and its admin token — including the stub the build wrote so the
# mitm-agent's restart handler could run. connector.yml creates the real one behind an ansible
# 'creates:' guard, so
# leaving anything here means every firewall built from this image has no connector secrets.
rm -rf /opt/controlclaw/connector
rm -f /etc/controlclaw/connector.env
${TEAMCHAT_SCRUB}
# Everything the mitm-agent wrote while it ran on the build box: its encrypted stores, its logs and
# its runtime directory. The role recreates each directory; none of their contents belongs to more
# than one box.
rm -rf /opt/controlclaw/state/* /opt/controlclaw/mitm/agent/* /opt/controlclaw/mitm/logs/* /opt/controlclaw/mitm/proxy/*
# OpenClaw's config, which holds the gateway token.
rm -rf /home/controlclaw/.openclaw /tmp/openclaw
# The live browser's Chrome profile — cookies, history, saved logins — and the NSS trust store,
# which only ever holds the org mitm CA.
rm -rf /home/controlclaw/.chrome /home/controlclaw/.pki /home/controlclaw/.config/google-chrome
rm -rf /home/controlclaw/.cache/google-chrome /home/controlclaw/.vnc
# Caddy's ACME account key, any certificate, and its autosaved config: all per-box.
rm -rf /var/lib/caddy/.local/share/caddy /var/lib/caddy/.config/caddy
# Host keys and machine-id must differ per box, or boxes are impersonatable and systemd/DHCP
# identifiers collide. Emptying (not deleting) machine-id makes systemd regenerate it on boot.
rm -f /etc/ssh/ssh_host_*
: > /etc/machine-id
rm -f /var/lib/dbus/machine-id
# What this box was built from, and what release it runs. Both are written by the role at the START
# of a play (provenance) and at the END (release), and the point of the first one is that a box which
# failed halfway through provisioning can still say where its Ansible came from. Baked, it would say
# the IMAGE BUILD's source on a box whose own play never got that far — a confident answer that is
# wrong, which is worse than no answer. The role rewrites both on every real boot.
#
# ${BASE_IMAGE_MARKER} is deliberately NOT in this list, and the difference is the point:
# provenance and release describe a BOX, so baked they would be a confident wrong answer about one.
# The marker describes this IMAGE — the commit it was built from — which stays true of every box
# built from it, and is what lets the role tell a matching image from a stale one. Deleting
# release.json is also what makes the box's "have I ever finished a provision?" test mean "first
# boot", so this line is load-bearing for the fast path rather than merely tidy.
rm -f /etc/controlclaw/provenance /etc/controlclaw/release.json
# Which build each component runs, and why (the Node fallback's markers). They describe a box, never
# an image: the build box has no keys, its Rust vm-agent crash-loops, and an older role's fallback
# then marked it \`crash-loop\` — so every agent built from that image ran Node for the whole
# release. Gone here whatever the role does; the inert check refuses a disk that still has any.
rm -rf ${RUNTIME_MARKERS_DIR}
# The born stamp (docs/infrastructure.md, "The born stamp"): when a box was given to its
# organization, which is what makes an agent NEW. It describes a box, never an image. Baked, it
# would be every agent's stamp: the role keeps a stamp that is there, so every agent built from this
# image would carry the build's time and none would ever be new, and the template and the skills an
# agent is created with would silently never be applied. The role does not write one in an image
# build (vm_id is image-build); removed here all the same, and the inert check refuses a disk that
# still has one. Named on its own: nothing else in this scrub touches it. /etc/controlclaw is not
# emptied (the image's marker lives there and must stay), only the files listed here are removed.
rm -f ${BORN_STAMP}
# Let cloud-init run from scratch on the real box rather than thinking it is already done.
cloud-init clean --logs --seed 2>/dev/null || rm -rf /var/lib/cloud/*
# Build traces.
rm -rf /root/.ansible /root/.ssh/known_hosts
rm -f /root/.bash_history /home/controlclaw/.bash_history
rm -f /root/build-base-image.sh
journalctl --rotate 2>/dev/null || true
journalctl --vacuum-time=1s 2>/dev/null || true
rm -f /var/log/auth.log* /var/log/cloud-init*.log
apt-get clean
${vm ? "" : `# A container image is pulled by every host: no caches. The first boot runs apt-get update.
rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache /tmp/* /var/tmp/* /var/log/ansible-pull.log
`}
# Fail loudly rather than snapshot a leak.
for f in /opt/controlclaw/keys/vm_private_key.pem /home/controlclaw/.openclaw/openclaw.json \\
         /var/lib/caddy/.local/share/caddy /home/controlclaw/.chrome \\
         /opt/controlclaw/mitm/ca /opt/controlclaw/connector /etc/controlclaw/connector.env; do
  [ -e "\$f" ] && bad "\$f survived the scrub"
done
ls /etc/ssh/ssh_host_* >/dev/null 2>&1 && bad "ssh host keys survived the scrub"
# A sweep for anything key-shaped that the explicit list above did not name, because the list is
# only as good as whoever last edited the role.
#
# Third-party package trees are excluded, and have to be. Anything that PARSES PEM contains the
# header as a literal: mitmproxy's venv ships test certificates, and jose — the vm-agent's one
# former runtime dependency — has "-----BEGIN PRIVATE KEY-----" in its source, so it matched twice over
# (once in node_modules, once in pnpm's content-addressed store). A check that cries wolf on a
# dependency is a check somebody deletes. What this is for is a key WE generated and failed to
# remove, and none of those live under a package directory.
# ${GBRAIN_BIN_DIR} likewise: it holds one published GBrain release binary, which carries the header as
# a literal (checked 2026-09-29), and nothing we generate is ever written next to it.
# ${RUST_RELEASE_DIR} likewise: the pinned Rust release, checked against its sha256 pins; the proxy and the
# firewall agent parse PEM.
# ${PRESTAGE_DIR} is excluded for the same reason as the venv above, and has to be: it is four
# published npm packages and their dependency trees, copied verbatim, and anything that parses PEM
# carries the header as a literal. Nothing we generate is ever written there — the build copies it
# out of the agent's home after the plugins were installed and before anything per-box existed.
# The three vm-agent bundles (index.js, gbrain.js, cc-runbook.js) are public build artifacts and are
# excluded by name. index.js and gbrain.js bundle jose, which has PEM parser literals. cc-runbook.js
# is the template runner, and it has the header in the pattern it uses to mask and refuse secrets.
# Per-box keys are written only under keys/, never into a shipped JavaScript bundle. The rest of the
# agent folder stays inside the sweep.
leaked=\$(find /opt/controlclaw /home/controlclaw -type f \\
  -not -path '*/mitm/venv/*' -not -path '*/node_modules/*' -not -path '*/.pnpm/*' \\
  -not -path '*/pnpm/store/*' -not -path '*/.cache/*' -not -path '${PRESTAGE_DIR}/*' \\
  -not -path '${GBRAIN_BIN_DIR}/*' \\
  -not -path '${RUST_RELEASE_DIR}/*' \\
  ${AGENT_BUNDLE_EXCLUSIONS} \\
  -exec grep -l -- "-----BEGIN .*PRIVATE KEY-----" {} + 2>/dev/null || true)
if [ -n "\$leaked" ]; then
  bad "a private key survived the scrub: \$(echo \$leaked | tr '\\n' ' ')"
fi

# Prove the files that matter survived, while we can still see them.
for f in /etc/systemd/system/openclaw.service /etc/systemd/system/controlclaw-agent.service \\
         /etc/systemd/system/browser-stream.service /etc/systemd/system/controlclaw-mitmproxy.service \\
         /etc/systemd/system/controlclaw-mitm-agent.service; do
  [ -s "\$f" ] || bad "\$f is empty"
done
[ -s /usr/lib/node_modules/openclaw/openclaw.mjs ] || bad "the openclaw binary is empty"
echo "OK: scrubbed"`;
}
