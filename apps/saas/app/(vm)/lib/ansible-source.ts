import type { VmAnsibleSource } from "@/lib/db/schema/vm";
import { isSelfHosted, isSelfHostedDev } from "@/lib/runtime-env";

/**
 * Where a box's Ansible comes from. A leaf module on purpose: `hetzner.ts` reads Hetzner
 * credentials at import-adjacent call sites and the console needs these two constants to label a
 * box, so they live here and are re-exported there rather than dragging the provisioning code
 * into a client bundle.
 */

// Production (public, auditable) ansible repo. Secured/production boxes are pinned to this repo
// on `main` (see provisioning.ts); dev and dev-secured boxes may name another.
export const PROD_ANSIBLE_REPO = "https://github.com/madarco/controlclaw-ansible.git";

// The branch of PROD_ANSIBLE_REPO that secured boxes are pinned to and update from, and that
// base images are built from. A commit reaches it by being promoted to production.
export const PROD_ANSIBLE_BRANCH = "main";

// The public test mirror: what unsecured boxes get by default, and the only repo a dev-secured
// pair may be built from (`scripts/dev-stage-bundles.sh` pushes test branches to it).
export const DEFAULT_ANSIBLE_REPO = "https://github.com/madarco/controlclaw-ansible-test.git";

/** What the console shows about a box built from something other than the pinned repo. */
export type DevBuildView = { repo: string; branch: string };

/**
 * The dev build to show next to a box, or null when there is nothing to say.
 *
 * "Nothing to say" is three things, and a reader wants the label to mean one: a production box
 * (the pinned repo on main), a box old enough to have no recorded source, and a plain UNSECURED
 * box — that one already says "Unsecured box", and it is not a dev-secured pair, so adding a
 * second badge saying the same thing only dilutes the one that means "a real pair off a branch".
 *
 * `repo` is the repo the row actually names, shortened to its last path segment. The source may be
 * a tunnel a developer's own machine is serving, so naming the test repo here would be a guess.
 */
export function devBuildOf(row: { secured: boolean; ansibleSource: VmAnsibleSource | null }): DevBuildView | null {
  if (!row.secured || !row.ansibleSource) return null;
  const { repoUrl, branch } = row.ansibleSource;
  if (repoUrl === PROD_ANSIBLE_REPO) return null;
  const repo = repoUrl.replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "") || repoUrl;
  return { repo, branch: branch || "default branch" };
}

/**
 * `ANSIBLE_UPDATE_ALLOW_UNVERIFIED=true`: new boxes track the branch tip instead of the newest commit
 * at least 24 hours old. In the cloud it is honoured everywhere, production included, until launch
 * (on purpose, owner's call). A self-hosted console ignores it unless it is a dev one: its owner's
 * boxes wait the 24 hours.
 */
let warnedUnverified = false;

export function ansibleUpdateAllowUnverified(): boolean {
  if (process.env.ANSIBLE_UPDATE_ALLOW_UNVERIFIED !== "true") return false;
  if (isSelfHosted() && !isSelfHostedDev()) {
    // Read on every page that checks for updates: say it once per process.
    if (!warnedUnverified) console.error("ANSIBLE_UPDATE_ALLOW_UNVERIFIED is set on a self-hosted console; ignoring it, boxes wait 24 hours for a change");
    warnedUnverified = true;
    return false;
  }
  return true;
}
