import "server-only";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, vmConfig, type VmDocker, type VmDockerPendingWhy } from "@/lib/db/schema/vm";
import { dockerHost, type DockerHostRow } from "@/lib/db/schema/docker-host";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { boxSize, DEFAULT_BOX_SIZE } from "@/app/(vm)/lib/box-sizes";
import { consoleCallbackUrl } from "@/app/(vm)/lib/callback-url";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { generateBootstrapToken, generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { ANSIBLE_VARS_FILE, agentSshDebug, provisionReporter } from "@/app/(vm)/lib/hetzner";
import { PROD_ANSIBLE_REPO, DEFAULT_ANSIBLE_REPO } from "@/app/(vm)/lib/ansible-source";
import { ansibleSourceRow, ansibleUpdatePin, armProvisionReports, isUniqueViolation, resolveAnsibleSource, writeProvisionRow } from "@/app/(vm)/lib/provisioning";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning-error";
import { firstProvisionVars } from "@/app/(vm)/lib/provisioning-vars";
import { isReservedAgentSlug } from "@/app/(agents)/lib/agents.schema";
import {
  BASE_IMAGE_CHOICE,
  hostArchProblem,
  EGRESS_LOCK_FAILED,
  ADDRESS,
  FIRST_BOOT,
  addressIn,
  boxLabels,
  containerName,
  containerVars,
  createArgs,
  cpusFor,
  egressDue,
  FIRST_BOOT_LIMIT_MS,
  PIDS_LIMIT,
  firstBootScript,
  memoryMbFor,
  nextAgentAddress,
  orgNetworks,
  parseCallOutput,
  VM_AGENT_CALL_SCRIPT,
  vmAgentCurlConfig,
  type BoxFile,
} from "./docker-box";
import { createBox, dockerBoxProvider, ensureFirstPublishedImage, ensureOrgNetworks, existingOrgSubnets, findBoxes, removeBox, removeOrgNetworks } from "./docker-box.server";
import { dockerConnect } from "./docker-hosts.server";
import { chooseBoxImage } from "./docker-image.server";
import { isPlatformRefusal } from "./docker-arch";
import { DockerHostError, usedSubnets, withTarget, type DockerTarget } from "./docker-target.server";
import { freeSubnetPairs } from "./docker-target";
import { dockerHostDomainSuffix, onHostQueue, syncFrontProxyRoutes } from "./front-proxy.server";
import { isRoutableHostname, PRIVATE_SUFFIX, WIDGET_SANDBOX_LABEL } from "./front-proxy";
import { BOX_CONSOLE_CA_FILE, FEATURES_LABEL, parseFeatures, privateCallbackEnabled, privateFeatureProblem } from "./console-private";
import { privateCallbackFor, type BoxCallback } from "./console-private.server";
import { pagesCertFor } from "./local-pages.server";

/**
 * Creating boxes in Docker (docs/plans/docker-provider.md §3, stage F3): an organization's firewall
 * container on its two networks, and agents behind it, each built by the Ansible role as a Hetzner
 * box is, registered with a bootstrap token. Hetzner's own path (`provisionOpenclawVm`) is not
 * touched: the cloud never reaches this file (`dockerAgentsEnabled()` is false there).
 */

const AGENT_NAME_TAKEN = "That name is taken. Pick another one.";

/** How a host is reached (`docker-hosts.server.ts`), swapped by the DB tests. */
export { dockerConnect };

async function hostRow(organizationId: string, hostId: string): Promise<DockerHostRow> {
  const [row] = await db.select().from(dockerHost).where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, hostId))).limit(1);
  if (!row) throw new ProvisioningError("No such Docker host in this organization.");
  // A check whose only problem is the box image's platforms does not block a create: the create's
  // own pull decides (`ensureFirstPublishedImage`). A check stored by PR 906 kept that as `ok: false`.
  if (!row.lastCheck?.ok && !isPlatformRefusal(row.lastCheck)) throw new ProvisioningError(`${row.name} has not passed its check. Run Check on Private cloud first.`);
  return row;
}

/**
 * The suffix a new box on this host is named under: the host's Agents' pages setting (sslip.io or
 * the owner's domain), or `.internal` when the host has no public address. A name under `.internal`
 * is never routed by the front proxy, and keeps it if the host gets a public address later.
 */
function dockerBoxDomainSuffix(host: DockerHostRow): string {
  return dockerHostDomainSuffix(host) ?? PRIVATE_SUFFIX;
}

/**
 * The host's CPUs, for `--cpus`: from its last check, else read now (`docker info`) and kept on the
 * host, so a host checked before the count was recorded is not asked for more than it has.
 */
async function hostCpus(t: DockerTarget, host: DockerHostRow): Promise<number | null> {
  if (host.lastCheck?.cpus) return host.lastCheck.cpus;
  const r = await t.run(["info", "--format", "{{.NCPU}}"], { timeoutMs: 20_000 });
  const n = Number(r.stdout.trim());
  if (r.code !== 0 || !Number.isInteger(n) || n <= 0) return null;
  // Merged into the check as it is now: a Check finishing meanwhile keeps its own result.
  if (host.lastCheck) await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || jsonb_build_object('cpus', ${n}::int)` }).where(eq(dockerHost.id, host.id));
  return n;
}

/**
 * The vars every box in Docker gets on top of a Hetzner box's (`firstProvisionVars`), with a private
 * callback's and the `.localhost` pages' when they apply (`extra`).
 */
function dockerVars(base: Record<string, string>, o: { dockerInside?: boolean; frontProxyIp: string; extra?: Record<string, string> }): Record<string, string> {
  return {
    ssh_debug: String(agentSshDebug()),
    ...base,
    // The role lets 80 and 443 in from the proxy box at Hetzner; on a Docker host, the front proxy.
    proxy_ip: o.frontProxyIp,
    ...containerVars({ dockerInside: o.dockerInside }),
    ...o.extra,
  };
}

/**
 * Whether a new box calls the console back privately (`privateCallbackFor`). The organization's
 * firewall decides once, when it is made: privately for This machine when the console has no public
 * address. Its agents then follow it either way, since only a firewall made privately can carry
 * their calls to the console's private name, and one made with the public address cannot.
 */
function wantsPrivateCallback(host: DockerHostRow, firewall: { docker: VmDocker | null } | undefined): boolean {
  if (firewall) return !!firewall.docker?.privateCallback;
  return host.kind === "local" && privateCallbackEnabled();
}

/** The callback a new box gets: the private one when `wantsPrivateCallback`, else the public one (refused when there is none). */
async function boxCallback(t: DockerTarget, host: DockerHostRow, install: string, outside: { name: string; subnet: string }, wantPrivate: boolean): Promise<BoxCallback | { appUrl: string }> {
  if (!wantPrivate) return { appUrl: consoleCallbackUrl() };
  const cb = await privateCallbackFor(t, host, install, outside, { force: true });
  if (!cb) throw new ProvisioningError("Only This machine can call the console back on its private name.");
  return cb;
}

/** The files a box starts with: the vars, the first-boot script, and the progress reporter. */
function firstBootFiles(vars: Record<string, string>, progress: Awaited<ReturnType<typeof armProvisionReports>>, callback?: BoxCallback | { appUrl: string }): BoxFile[] {
  const source = resolveAnsibleSource({ secured: true });
  const repoUrl = source.repoUrl ?? DEFAULT_ANSIBLE_REPO;
  const files: BoxFile[] = [
    { path: ANSIBLE_VARS_FILE, content: JSON.stringify(vars), mode: 0o600 },
    { path: FIRST_BOOT.script, content: firstBootScript({ repoUrl, branch: source.branch, full: repoUrl !== PROD_ANSIBLE_REPO, reports: !!progress }), mode: 0o700 },
  ];
  // The private callback's CA, for the progress reports sent before the role installs it.
  const caPem = callback && "caPem" in callback ? callback.caPem : null;
  if (caPem) files.push({ path: BOX_CONSOLE_CA_FILE, content: caPem, mode: 0o644 });
  if (progress) {
    // The reporter drops a log line that holds a secret: a PEM key is many lines, so each of its own.
    const keyLines = (vars.cc_tls_key_pem ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("-----"));
    const secrets = [progress.token, vars.vm_bootstrap_token ?? "", ...keyLines];
    files.push({ path: FIRST_BOOT.reporter, content: provisionReporter(progress, secrets, caPem ? BOX_CONSOLE_CA_FILE : undefined), mode: 0o700 });
  }
  return files;
}

/**
 * The organization's firewall on this host, made on its first Docker agent. One firewall per
 * organization (`vm_one_mitm_per_org`): an organization whose firewall is at Hetzner or adopted
 * gets no Docker agents, and one whose firewall is on another Docker host is told where.
 */
/** A box image's features label (`FEATURES_LABEL`), split; null when it could not be read. */
async function imageFeatures(t: DockerTarget, image: string): Promise<string[] | null> {
  const label = await t.run(["image", "inspect", "--format", `{{index .Config.Labels "${FEATURES_LABEL}"}}`, image]);
  return label.code === 0 ? parseFeatures(label.stdout) : null;
}

/**
 * Why the organization's existing firewall cannot take a private or `.localhost` agent: the image
 * its container was made from (by id, whatever its tag says now) does not list the feature. Null
 * when it can, or when there is no firewall yet (it is made from the image just checked).
 */
async function existingFirewallImageProblem(t: DockerTarget, organizationId: string, privateCallback: boolean): Promise<string | null> {
  const fw = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")), columns: { provider: true, docker: true } });
  if (!fw || fw.provider !== "docker" || !fw.docker?.container) return null;
  const used = await t.run(["container", "inspect", "--format", "{{.Image}}", fw.docker.container]);
  const id = used.code === 0 ? used.stdout.trim() : "";
  return privateFeatureProblem({
    image: fw.docker.image || fw.docker.container,
    labelled: id ? await imageFeatures(t, id) : null,
    builtOnHost: (fw.docker.image ?? "").startsWith("controlclaw-box-base:"),
    own: false,
    of: "firewall",
    privateCallback,
  });
}

export async function ensureOrgDockerFirewall(t: DockerTarget, host: DockerHostRow, organizationId: string, image: BoxImage): Promise<typeof vm.$inferSelect> {
  const existing = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")) });
  if (existing) return usableFirewall(existing, host);
  return createOrgDockerFirewall(t, host, organizationId, image);
}

/** How long a create waits for the organization's firewall that another create is making. */
const FIREWALL_WAIT_MS = 120_000;

/**
 * An existing firewall row an agent may be placed behind: in Docker, on this host, and made. One
 * another create is still making is waited for (its networks come with it); one in error or being
 * deleted is refused, so no agent is created that could never reach the internet.
 */
async function usableFirewall(existing: typeof vm.$inferSelect, host: DockerHostRow): Promise<typeof vm.$inferSelect> {
  let row = existing;
  {
    if (row.provider !== "docker") {
      throw new ProvisioningError("This organization's firewall is not in Docker, so its agents cannot be either. Agents go behind the firewall the organization has.");
    }
    if (row.dockerHostId !== host.id) throw new ProvisioningError("This organization's firewall is on another Docker host. Its agents go on that host.");
  }
  const until = Date.now() + FIREWALL_WAIT_MS;
  while (row.status === "creating" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    const fresh = await db.query.vm.findFirst({ where: eq(vm.id, row.id) });
    if (!fresh) throw new ProvisioningError("The organization's firewall was removed while it was being made. Try again.");
    row = fresh;
  }
  if (row.status === "creating") throw new ProvisioningError("The organization's firewall is still being made. Try again in a minute.");
  if (row.status === "error" || row.status === "deleting" || row.status === "off") {
    const state = row.status === "error" ? "in error" : row.status === "off" ? "stopped" : "being deleted";
    throw new ProvisioningError(`The organization's firewall is ${state}. Agents go behind it once it runs again or is gone.`);
  }
  if (row.idleSince) await db.update(vm).set({ idleSince: null }).where(eq(vm.id, row.id));
  return row;
}

/** The box image a create uses: its name (kept on the row) and the id `ensureFirstPublishedImage` checked (what containers are created from). */
type BoxImage = { image: string; id: string; platform?: string };

async function createOrgDockerFirewall(t: DockerTarget, host: DockerHostRow, organizationId: string, boxImage: BoxImage): Promise<typeof vm.$inferSelect> {
  const install = await installId();
  const names = orgNetworks(install, organizationId);
  const id = cuid();
  const name = `mitm-${id.slice(0, 8)}`;
  const domainSuffix = dockerBoxDomainSuffix(host);
  const saasKeys = generateEd25519Keypair();
  const wantsPrivate = wantsPrivateCallback(host, undefined);
  // The subnets and the row in the host's queue (`onHostQueue`): a sync's network cleanup removes an
  // organization's networks once no row of it is on the host, so it must not run between reading a
  // left-behind pair here and writing the row that keeps it.
  const claim = await onHostQueue(host.id, async (): Promise<{ winner: typeof vm.$inferSelect } | { subnets: { agents: string; outside: string }; docker: VmDocker }> => {
    // Networks left from an earlier firewall of this organization are used with the subnets they have.
    let subnets = await existingOrgSubnets(t, { installId: install, organizationId, names });
    if (!subnets) {
      const used = await usedSubnets(t);
      if (!used) throw new ProvisioningError(`The console could not list the networks on ${host.name}.`);
      const pair = freeSubnetPairs(used)[0];
      if (!pair) throw new ProvisioningError(`No free networks are left on ${host.name}.`);
      subnets = { agents: pair[0], outside: pair[1] };
    }
    const ip = addressIn(subnets.agents, ADDRESS.firewall);
    const docker: VmDocker = {
      container: containerName(install, name),
      agentsNetwork: names.agents,
      outsideNetwork: names.outside,
      ip,
      subnets,
      memoryMb: memoryMbFor(2),
      image: "",
      // Decided now and written with the row: another create that reads this firewall while it is
      // still being made must see which callback its agents get (`wantsPrivateCallback`).
      ...(wantsPrivate ? { privateCallback: true } : {}),
    };
    try {
      await writeProvisionRow({
        id, organizationId, name, domainSuffix, provider: "docker", status: "creating", role: "mitm", secured: true,
        ansibleSource: ansibleSourceRow({ secured: true }), ramGb: 2, dockerHostId: host.id, docker, privateIp: ip,
        saasPublicKey: saasKeys.publicKey, saasPrivateKey: saasKeys.privateKey, vmPublicKey: null, vmPrivateKey: null,
      }, false);
    } catch (error) {
      // Another create made it first: wait for that one.
      if (isUniqueViolation(error)) {
        const winner = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")) });
        if (winner) return { winner };
      }
      throw new ProvisioningError("Could not record the firewall.", { cause: error });
    }
    return { subnets, docker };
  });
  if ("winner" in claim) return usableFirewall(claim.winner, host);
  const { subnets, docker } = claim;
  const ip = addressIn(subnets.agents, ADDRESS.firewall);

  const want = boxLabels({ installId: install, organizationId, vmId: id, role: "firewall" });
  try {
    await db.insert(vmConfig).values({ id: cuid(), vmId: id });
    await ensureOrgNetworks(t, { installId: install, organizationId, names, subnets });
    // On `outside`, where the console relay is joined (a console with nothing public).
    const callback = await boxCallback(t, host, install, { name: names.outside, subnet: subnets.outside }, wantsPrivate);
    const appUrl = callback.appUrl;
    const isPrivate = "caPem" in callback;
    const hostname = agentHostname({ name, domainSuffix });
    const pages = await pagesCertFor(host, [hostname]);
    // Already on the host: `ensureFirstPublishedImage` pulled it before anything was made. The
    // container is created from the id it checked; the row keeps the name.
    const image = boxImage.image;
    const boot = generateBootstrapToken();
    const progress = await armProvisionReports(id, appUrl);
    const vars = dockerVars(
      {
        ...firstProvisionVars({ role: "mitm", vmId: id, organizationId, hostname, appUrl,
          bootstrapToken: boot.token, saasPublicKey: saasKeys.publicKey, proxyIp: "", updatePin: ansibleUpdatePin({ secured: true }), encryption: {}, acmeOptional: !!pages }),
        // The firewall's own subnet is the organization's agents network, not Hetzner's 10.0.0.0/16.
        mitm_private_subnet: subnets.agents,
      },
      { frontProxyIp: addressIn(subnets.agents, ADDRESS.frontProxy), extra: { ...("vars" in callback ? callback.vars : {}), ...pages?.vars } },
    );
    const containerId = await createBox(t, {
      name: docker.container,
      args: createArgs({ name: docker.container, hostname: name, image: boxImage.id, labels: want, network: names.agents, ip, memoryMb: docker.memoryMb, cpus: Math.min(2, (await hostCpus(t, host)) ?? 2), pidsLimit: PIDS_LIMIT.firewall, platform: boxImage.platform, addHosts: "addHosts" in callback ? callback.addHosts : [] }),
      files: firstBootFiles(vars, progress, callback),
      // The firewall keeps `outside`: it is the organization's only way out.
      networks: [{ name: names.outside }],
      want,
    });
    const [updated] = await db
      .update(vm)
      .set({ status: "initializing", docker: { ...docker, containerId, image, ...(isPrivate ? { privateCallback: true } : {}), ...(pages ? { pagesCertNotAfter: pages.notAfter } : {}) }, bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt })
      .where(eq(vm.id, id))
      .returning();
    return updated;
  } catch (error) {
    await removeBox(t, docker.container, want).catch(() => {});
    await removeOrgNetworks(t, { installId: install, organizationId, names }).catch(() => {});
    await db.delete(vmConfig).where(eq(vmConfig.vmId, id)).catch(() => {});
    await db.delete(vm).where(eq(vm.id, id)).catch(() => {});
    if (error instanceof ProvisioningError || error instanceof DockerHostError) throw new ProvisioningError(error.message, { cause: error });
    throw new ProvisioningError("Could not create the firewall in Docker.", { cause: error });
  }
}

export type ProvisionDockerAgentInput = {
  organizationId: string;
  name: string;
  hostId: string;
  size?: string;
  /** `--privileged`, for Docker inside the agent. Only a person turns it on. */
  dockerInside?: boolean;
  config?: unknown;
};

/**
 * An agent in Docker: its row, the organization's firewall if this is the first, the container
 * built by the role at first boot, registered with its bootstrap token. On a failure everything it
 * made is removed by label, as `provisionOpenclawVm` removes a server.
 */
export async function provisionDockerAgent(input: ProvisionDockerAgentInput): Promise<typeof vm.$inferSelect> {
  if (!dockerAgentsEnabled()) throw new ProvisioningError("This console does not create agents in Docker.");
  if (isReservedAgentSlug(input.name)) throw new ProvisioningError("Firewall, brain and generated pool names are reserved. Pick another one.");
  const host = await hostRow(input.organizationId, input.hostId);
  // No address for the box to call back is refused here, before anything is made. The organization's
  // firewall decides which (`wantsPrivateCallback`): a firewall made with the public address needs
  // one still, also when the console has none any more.
  const existingFw = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, input.organizationId), eq(vm.role, "mitm")) });
  const privateCallback = wantsPrivateCallback(host, existingFw);
  if (!privateCallback) {
    try {
      consoleCallbackUrl();
    } catch (error) {
      if (existingFw?.docker && host.kind === "local" && privateCallbackEnabled()) {
        throw new ProvisioningError(
          "This organization's firewall was made when the console had a public address, and boxes behind it call the console there. Give the console that address again (controlclaw console up --public-url), or delete the firewall with its agents so a new one is made with the private address.",
          { cause: error },
        );
      }
      throw error;
    }
  }
  // An architecture no box image is built for. Whether the image has a build for this host is the
  // pull's to say (`ensureFirstPublishedImage`): the check's answer may be older than the release.
  const archProblem = hostArchProblem(host.lastCheck?.arch);
  if (archProblem) throw new ProvisioningError(archProblem);
  // The image of the release a new box gets, refused here, before anything is made, when there is none.
  const chosen = await chooseBoxImage();
  if ("problem" in chosen) throw new ProvisioningError(chosen.problem);
  // The names the host's front proxy routes come from the host's own setting (Agents' pages). A
  // handle the proxy cannot route is refused before anything is made, rather than made with no pages.
  const domainSuffix = dockerBoxDomainSuffix(host);
  // `sandbox.<agent>` is every agent's widget site (the front proxy routes it): an agent named
  // `sandbox` could claim another agent's widget name once the host's domain is changed to one under
  // that agent's, and the proxy then routes the name to neither.
  if (input.name === WIDGET_SANDBOX_LABEL) {
    throw new ProvisioningError(`"${WIDGET_SANDBOX_LABEL}" is the name of every agent's widget site on a Docker host. Pick another name.`);
  }
  // Its widget site's name too, which is 8 characters longer.
  if (domainSuffix !== PRIVATE_SUFFIX && !isRoutableHostname(`${WIDGET_SANDBOX_LABEL}.${input.name}.${domainSuffix}`)) {
    throw new ProvisioningError(
      `"${input.name}" cannot be served as a web address on a Docker host: no two hyphens after the first two characters, no hyphen at the end, and its widget site's address (${WIDGET_SANDBOX_LABEL}.<name>.${domainSuffix}) at most 253 characters. Pick another name.`,
    );
  }
  const sizeDef = boxSize(input.size ?? DEFAULT_BOX_SIZE);
  if (!sizeDef) throw new ProvisioningError(`Unknown agent size "${input.size}".`);

  return withTarget(
    () => dockerConnect.connect(host),
    async (t) => {
      // The image first, before any row or network: a release whose image is not published is refused
      // with nothing made, and the long first pull on a host (about 3.5 GB) does not hold a firewall in
      // `creating`, which another create waits for only two minutes.
      // Its refusal is the person's to read (`createAgent` shows only a ProvisioningError's words).
      let boxImage: BoxImage;
      try {
        boxImage = await ensureFirstPublishedImage(t, await installId(), chosen.images, chosen.override);
      } catch (error) {
        if (error instanceof DockerHostError) throw new ProvisioningError(error.message, { cause: error });
        throw error;
      }
      // The private callback and the `.localhost` pages need a box image whose role knows them.
      const needsPrivate = privateCallback || host.publicNames?.mode === "local";
      if (needsPrivate) {
        // What the image itself says it can do (its label), never a version number.
        const problem = privateFeatureProblem({
          image: boxImage.image,
          labelled: await imageFeatures(t, boxImage.id),
          builtOnHost: chosen.images[0] === BASE_IMAGE_CHOICE,
          own: chosen.override,
          of: "agent",
          privateCallback,
        });
        if (problem) throw new ProvisioningError(problem);
        // The organization's firewall, when it is already there: made from an image of its own.
        const fw = await existingFirewallImageProblem(t, input.organizationId, privateCallback);
        if (fw) throw new ProvisioningError(fw);
      }
      const firewall = await ensureOrgDockerFirewall(t, host, input.organizationId, boxImage);
      const fwDocker = firewall.docker;
      if (!fwDocker?.subnets) throw new ProvisioningError("The firewall's networks are not recorded.");
      const install = await installId();
      const id = cuid();
      const saasKeys = generateEd25519Keypair();

      // The next free address on the organization's agents network, taken with the row in one
      // transaction under a lock per organization: two creates never pick the same one. Rows being
      // deleted count, since their containers may still hold theirs.
      let docker!: VmDocker;
      let ip!: string;
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`cc-docker-ip:${input.organizationId}`}))`);
          const siblings = await tx.select({ docker: vm.docker }).from(vm).where(and(eq(vm.organizationId, input.organizationId), eq(vm.provider, "docker")));
          const next = nextAgentAddress(fwDocker.subnets!.agents, siblings.map((s) => s.docker?.ip));
          if (!next) throw new ProvisioningError("This organization's agents network on the host is full.");
          ip = next;
          docker = {
            container: containerName(install, input.name),
            agentsNetwork: fwDocker.agentsNetwork,
            outsideNetwork: fwDocker.outsideNetwork,
            ip,
            memoryMb: memoryMbFor(sizeDef.ramGb),
            dockerInside: !!input.dockerInside,
            image: "",
          };
          await tx.insert(vm).values({
            id, organizationId: input.organizationId, name: input.name, domainSuffix, provider: "docker", status: "creating", role: "openclaw",
            secured: true, ansibleSource: ansibleSourceRow({ secured: true }), ramGb: sizeDef.ramGb, dockerHostId: host.id, docker, privateIp: ip,
            saasPublicKey: saasKeys.publicKey, saasPrivateKey: saasKeys.privateKey, vmPublicKey: null, vmPrivateKey: null,
          });
        });
      } catch (error) {
        if (error instanceof ProvisioningError) throw error;
        if (isUniqueViolation(error)) throw new ProvisioningError(AGENT_NAME_TAKEN, { cause: error });
        throw error;
      }

      const want = boxLabels({ installId: install, organizationId: input.organizationId, vmId: id, role: "agent" });
      try {
        await db.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: (input.config as never) ?? null });
        // Already on the host: `ensureFirstPublishedImage` pulled it before anything was made. The
        // container is created from the id it checked; the row keeps the name.
        const image = boxImage.image;
        const callback = await boxCallback(t, host, install, { name: fwDocker.outsideNetwork, subnet: fwDocker.subnets.outside }, !!fwDocker.privateCallback);
        const appUrl = callback.appUrl;
        const isPrivate = "caPem" in callback;
        const hostname = agentHostname({ name: input.name, domainSuffix });
        const pages = await pagesCertFor(host, [hostname, `${WIDGET_SANDBOX_LABEL}.${hostname}`]);
        const boot = generateBootstrapToken();
        const progress = await armProvisionReports(id, appUrl);
        const vars = dockerVars(
          firstProvisionVars({ role: "openclaw", vmId: id, organizationId: input.organizationId, hostname,
            appUrl, bootstrapToken: boot.token, saasPublicKey: saasKeys.publicKey, proxyIp: "", firewallPrivateIp: fwDocker.ip,
            firewallPublicKey: firewall.vmPublicKey ?? "", updatePin: ansibleUpdatePin({ secured: true }), encryption: {}, acmeOptional: !!pages }),
          { dockerInside: input.dockerInside, frontProxyIp: addressIn(fwDocker.subnets.agents, ADDRESS.frontProxy), extra: { ...("vars" in callback ? callback.vars : {}), ...pages?.vars } },
        );
        const cpus = cpusFor(sizeDef.ramGb, await hostCpus(t, host));
        const containerId = await createBox(t, {
          name: docker.container,
          args: createArgs({ name: docker.container, hostname: input.name, image: boxImage.id, labels: want, network: docker.agentsNetwork, ip, memoryMb: docker.memoryMb, cpus, pidsLimit: PIDS_LIMIT.agent, dockerInside: input.dockerInside, platform: boxImage.platform, addHosts: "addHosts" in callback ? callback.addHosts : [] }),
          files: firstBootFiles(vars, progress, callback),
          // `outside` for the first boot only (GitHub, apt), as a Hetzner box is locked down on
          // /ready: `lockDockerEgress` disconnects it then.
          networks: [{ name: docker.outsideNetwork }],
          want,
        });
        const [updated] = await db
          .update(vm)
          .set({ status: "initializing", docker: { ...docker, containerId, image, cpus, ...(isPrivate ? { privateCallback: true } : {}), ...(pages ? { pagesCertNotAfter: pages.notAfter } : {}) }, bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt })
          .where(eq(vm.id, id))
          .returning();
        if (!updated) throw new ProvisioningError("The agent was removed while it was being created. Nothing was kept.");
        await syncFrontProxyRoutes(host.id).catch((error) => console.warn("[docker] front proxy routes not updated", { error }));
        return updated;
      } catch (error) {
        console.error(`provisionDockerAgent failed for ${input.name}:`, error);
        await removeBox(t, docker.container, want).catch(() => {});
        await db.delete(vmConfig).where(eq(vmConfig.vmId, id)).catch(() => {});
        await db.delete(vm).where(eq(vm.id, id)).catch(() => {});
        if (error instanceof ProvisioningError) throw error;
        if (error instanceof DockerHostError) throw new ProvisioningError(error.message, { cause: error });
        throw new ProvisioningError("Could not create the agent in Docker.", { cause: error });
      }
    },
  );
}

/** A provider for one Docker box row. */
async function providerFor(row: typeof vm.$inferSelect, t: DockerTarget) {
  if (row.provider !== "docker" || !row.docker) throw new ProvisioningError("Not a box in Docker.");
  return dockerBoxProvider(t, { installId: await installId(), vmId: row.id, agentsNetwork: row.docker.agentsNetwork, outsideNetwork: row.docker.outsideNetwork });
}

/** Runs `use` with the row's host and its provider. */
export async function withDockerBox<T>(row: typeof vm.$inferSelect, use: (p: Awaited<ReturnType<typeof providerFor>>, ref: string, t: DockerTarget) => Promise<T>): Promise<T> {
  if (!row.dockerHostId || !row.docker) throw new ProvisioningError("Not a box in Docker.");
  const [host] = await db.select().from(dockerHost).where(eq(dockerHost.id, row.dockerHostId)).limit(1);
  if (!host) throw new ProvisioningError("This box's Docker host is gone from the console.");
  return withTarget(() => dockerConnect.connect(host), async (t) => use(await providerFor(row, t), row.docker!.container, t));
}

/**
 * The agent's only way out becomes the firewall, as the egress firewall does at Hetzner: `outside`
 * disconnected (on /ready, before a Start, from the poll and the sweep). Idempotent; recorded on the
 * row, so a locked agent costs no Docker call afterwards. A firewall keeps `outside`. Works on a
 * stopped container too.
 */
export async function lockDockerEgress(row: typeof vm.$inferSelect): Promise<void> {
  if (row.provider !== "docker" || row.role !== "openclaw" || !row.docker) return;
  await withDockerBox(row, (p, ref) => p.egressLock(ref, true));
  // Locked, and no longer waiting on its host (the Problem closes on the next problems sweep).
  await db.update(vm).set({ docker: sql`(${vm.docker} - 'egressPendingSince' - 'egressPendingWhy') || '{"egressLocked": true}'::jsonb` }).where(eq(vm.id, row.id));
}

/**
 * The lock could not be made, nor the container stopped: the row says since when
 * (`docker.egressPendingSince`) and why (`egressPendingWhy`: the host does not answer, or it answers
 * and the stop did not take), which opens the `docker_egress_unlocked` Problem and a line on the
 * agent's Docker panel. The time is kept from the first time, so the Problem says how long it has
 * been; the why is the latest.
 */
async function markEgressPending(row: Pick<typeof vm.$inferSelect, "id">, now: number, why: VmDockerPendingWhy): Promise<void> {
  const since = new Date(now).toISOString();
  await db
    .update(vm)
    .set({ docker: sql`${vm.docker} || jsonb_build_object('egressPendingSince', coalesce(${vm.docker}->>'egressPendingSince', ${since}::text), 'egressPendingWhy', ${why}::text)` })
    .where(eq(vm.id, row.id));
}

/**
 * After a lock and a stop that both did not take (`/ready`): the row marked pending with why, or
 * recorded as locked when its container turns out to be gone.
 */
export async function noteEgressNotLocked(row: typeof vm.$inferSelect, now = Date.now()): Promise<void> {
  const why = await pendingWhy(row, now);
  if (why !== "gone") await markEgressPending(row, now, why);
}

/** After a lock or a stop that did not take: why, from whether the host answers at all. */
async function pendingWhy(row: typeof vm.$inferSelect, now: number): Promise<VmDockerPendingWhy | "gone"> {
  const state = await containerState(row, now);
  return state === "gone" ? "gone" : state === "unreachable" ? "unreachable" : "stop_failed";
}

/**
 * The egress lock did not take, or the first boot ran out of time: stop the container, then lock
 * it while it is stopped (a disconnect works on a stopped container). A running agent, or one whose
 * first boot ran out of time, is marked in error with why; one already in error, off or being
 * deleted keeps its status and message (its container may still run: a first boot that failed
 * leaves it running, so it is stopped all the same). Any other status (running, a first boot that
 * `/ready` has just ended, starting, stopping) is marked in error: its container is stopped now. The
 * status is the row's own, never one the caller read before it changed. Nothing is written when the stop does not
 * take: the host does not answer, and the caller marks the lock as pending. Returns whether it was
 * stopped.
 */
export async function failClosedDockerEgress(
  row: typeof vm.$inferSelect,
  why = EGRESS_LOCK_FAILED,
  opts: { firstBootFailed?: boolean } = {},
): Promise<boolean> {
  if (row.provider !== "docker" || row.role !== "openclaw") return false;
  try {
    await withDockerBox(row, (p, ref) => p.power(ref, "off"));
  } catch (error) {
    console.error("[docker] could not stop an agent whose egress is not locked; trying again on the next sweep", { vmId: row.id, error });
    return false;
  }
  // The status is read in the update itself, not from the caller's copy: a person who stopped it
  // meanwhile keeps their `off` and their reason, and a delete keeps its `deleting`. A first boot
  // that ran out of time is recorded on the row whatever its status (Start then refuses it), and
  // takes the place of an earlier error's message.
  if (opts.firstBootFailed) await db.update(vm).set({ docker: sql`${vm.docker} || '{"firstBootFailed": true}'::jsonb` }).where(eq(vm.id, row.id));
  await db
    .update(vm)
    .set({ status: "error", errorMessage: why })
    .where(and(eq(vm.id, row.id), notInArray(vm.status, opts.firstBootFailed ? ["off", "deleting"] : ["off", "error", "deleting"])));
  await lockDockerEgress(row).catch((error) => console.error("[docker] could not lock a stopped agent's egress", { vmId: row.id, error }));
  return true;
}

/**
 * The lock from the status poll and the sweep. An agent past its first boot is locked; if that
 * fails, its container is stopped and locked while stopped (fails closed, as /ready). One whose
 * first boot ran out of time is stopped and locked. A container that is gone has no way out: it is
 * recorded as locked. When the host does not answer, nothing can be enforced: the row says so
 * (`markEgressPending`), and the agent's card and page show the `docker_egress_unlocked` Problem.
 */
export async function ensureDockerEgressLocked(row: typeof vm.$inferSelect, now = Date.now()): Promise<"locked" | "stopped" | "pending" | "gone" | null> {
  const due = egressDue(row, now);
  if (!due) return null;
  if (due === "timeout") {
    const stopped = await failClosedDockerEgress(row, `It did not finish setting up within ${FIRST_BOOT_LIMIT_MS / 60_000} minutes, so it was stopped and its only way out locked to the firewall. Delete it and create it again.`, { firstBootFailed: true });
    if (stopped) return "stopped";
    const why = await pendingWhy(row, now);
    if (why === "gone") return "gone";
    await markEgressPending(row, now, why);
    return "pending";
  }
  try {
    await lockDockerEgress(row);
    return "locked";
  } catch (error) {
    const state = await containerState(row, now);
    if (state === "gone") return "gone";
    // The host does not answer: a stop would not either. One try fewer, so the page's poll is not held up.
    if (state === "unreachable") {
      await markEgressPending(row, now, "unreachable");
      return "pending";
    }
    console.error("[docker] egress lock failed; stopping the agent", { vmId: row.id, status: row.status, error });
    if (await failClosedDockerEgress(row)) return "stopped";
    const why = await pendingWhy(row, now);
    if (why === "gone") return "gone";
    await markEgressPending(row, now, why);
    return "pending";
  }
}

/**
 * What Docker says of the box's container: `gone` (it does not exist), `unreachable` (the host does
 * not answer) or `there`. A gone one has no way out: the row is recorded as locked, and a row still
 * in its first boot as failed, so neither the poll nor the sweep tries again every two minutes.
 */
async function containerState(row: typeof vm.$inferSelect, now: number): Promise<"gone" | "unreachable" | "there"> {
  let state: string;
  try {
    state = (await withDockerBox(row, (p, ref) => p.getServer(ref))).state;
  } catch {
    return "unreachable";
  }
  if (state !== "missing") return "there";
  await db.update(vm).set({ docker: sql`(${vm.docker} - 'egressPendingSince' - 'egressPendingWhy') || '{"egressLocked": true}'::jsonb` }).where(eq(vm.id, row.id));
  // In error, so it does not read running with no container. Decided in the update, not from the
  // caller's copy: off (a person's stop), deleting (its delete owns it) and an earlier error (its
  // reason) are kept.
  await db
    .update(vm)
    .set({
      status: "error",
      // The wording from the row's own status, not the caller's copy (`/ready`'s is still initializing).
      errorMessage: sql`case when ${vm.status} in ('creating', 'initializing') then ${"Its container is gone from its Docker host before it finished setting up. Delete it and create it again."} else ${"Its container is gone from its Docker host. Delete it and create it again."} end`,
    })
    .where(and(eq(vm.id, row.id), notInArray(vm.status, ["off", "deleting", "error"])));
  void now;
  return "gone";
}

/** How many agents this console has in Docker (the start-up warning about the scheduler). */
export async function countDockerAgents(): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(vm).where(and(eq(vm.provider, "docker"), eq(vm.role, "openclaw")));
  return Number(r?.n ?? 0);
}

/**
 * The sweep (a self-hosted console's own scheduler, `docker.cron.ts`): every agent in Docker whose
 * egress is not locked yet. Hosts in parallel, a host's agents one after the other: an SSH host that
 * does not answer costs its own agents' timeouts, not the others'.
 */
export async function sweepDockerEgress(now = Date.now()): Promise<{ locked: number; stopped: number; pending: number }> {
  const rows = await db.select().from(vm).where(and(eq(vm.provider, "docker"), eq(vm.role, "openclaw"), sql`coalesce((${vm.docker}->>'egressLocked')::boolean, false) = false`));
  const byHost = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) byHost.set(r.dockerHostId ?? "-", [...(byHost.get(r.dockerHostId ?? "-") ?? []), r]);
  const counts = { locked: 0, stopped: 0, pending: 0 };
  await Promise.all(
    [...byHost.values()].map(async (list) => {
      for (const row of list) {
        const r = await ensureDockerEgressLocked(row, now).catch((error) => {
          console.error("[docker] egress sweep failed for an agent", { vmId: row.id, error });
          return null;
        });
        if (r === "locked" || r === "gone") counts.locked++;
        if (r === "stopped") counts.stopped++;
        if (r === "pending") counts.pending++;
      }
    }),
  );
  return counts;
}

/** Removes a box's container (by its labels); the firewall also takes the organization's networks when it is the last box. */
export async function teardownDockerBox(row: typeof vm.$inferSelect): Promise<void> {
  // The order (docs/features/private-cloud.md, When the console syncs it): the container, then the
  // sync, which takes the front proxy off the organization's agents network once no box is left on
  // it, then the networks. A network the proxy is still on cannot be removed.
  await withDockerBox(row, (p, ref) => p.deleteServer(ref));
  if (row.dockerHostId) {
    await syncFrontProxyRoutes(row.dockerHostId).catch((error) => console.warn("[docker] front proxy routes not updated; the periodic sync tries again", { vmId: row.id, error }));
  }
  if (row.role !== "mitm") return;
  // After a failed sync the proxy may still be on the agents network, which Docker then refuses to
  // remove: `removeOrgNetworks` stops there and keeps `outside` too, so the pair stays whole, and
  // the next sync that takes the proxy off removes both (`syncOn`).
  await withDockerBox(row, async (_p, _ref, t) => {
    const install = await installId();
    const left = await findBoxes(t, boxLabels({ installId: install, organizationId: row.organizationId }));
    if (!left.length) await removeOrgNetworks(t, { installId: install, organizationId: row.organizationId, names: { agents: row.docker!.agentsNetwork, outside: row.docker!.outsideNetwork } });
  });
}

/** The organization's boxes in Docker on a host, for the orphan report. */
export async function dockerRowsOnHost(hostId: string): Promise<{ id: string }[]> {
  return db.select({ id: vm.id }).from(vm).where(and(eq(vm.dockerHostId, hostId), inArray(vm.provider, ["docker"])));
}

/** Power a box in Docker: `docker stop`, `start` or `restart`. A stopped box stays stopped after the host reboots. */
export async function powerDockerBox(row: typeof vm.$inferSelect, op: "on" | "off" | "reboot"): Promise<void> {
  await withDockerBox(row, (p, ref) => p.power(ref, op));
}

/** The memory limits a person can pick for a box in Docker, in GB. */
export const DOCKER_MEMORY_GB = [2, 4, 8, 16, 32] as const;

/** Change a box's memory limit, with no restart, and record it. */
export async function setDockerBoxMemory(row: typeof vm.$inferSelect, gb: number): Promise<void> {
  if (!DOCKER_MEMORY_GB.includes(gb as (typeof DOCKER_MEMORY_GB)[number])) throw new ProvisioningError(`Pick one of ${DOCKER_MEMORY_GB.join(", ")} GB.`);
  if (row.role !== "openclaw") throw new ProvisioningError("Only agents' memory can be changed. The firewall keeps its 2 GB.");
  const memoryMb = memoryMbFor(gb);
  const [host] = row.dockerHostId ? await db.select().from(dockerHost).where(eq(dockerHost.id, row.dockerHostId)).limit(1) : [];
  let cpus = 0;
  await withDockerBox(row, async (p, ref, t) => {
    cpus = cpusFor(gb, host ? await hostCpus(t, host) : null);
    await p.resize(ref, memoryMb, cpus);
  });
  // Merged into the column as it is now, not a copy read before the change: a lock or a failed
  // first boot written meanwhile stays.
  await db.update(vm).set({ ramGb: gb, docker: sql`${vm.docker} || jsonb_build_object('memoryMb', ${memoryMb}::int, 'cpus', ${cpus}::numeric)` }).where(eq(vm.id, row.id));
}

/** What Docker says about a box now: for the status poll and the agent's page. */
export async function dockerBoxState(row: typeof vm.$inferSelect) {
  return withDockerBox(row, (p, ref) => p.getServer(ref));
}

/**
 * A console call to a box in Docker (`agentRequest` for `provider: "docker"`), as a Response. Made
 * inside the box with `docker exec` and curl to its vm-agent on loopback, as Caddy would forward it:
 * the box needs no public name for it, so it works before the front proxy (F4) and on a host with
 * no public address. The token is signed as for a Hetzner box.
 */
export async function dockerAgentRequest(vmId: string, path: string, method: "GET" | "POST", token: string, body?: unknown, timeoutMs = 30_000): Promise<Response> {
  const row = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
  if (!row?.docker) return Response.json({ error: "This agent's container is not recorded." }, { status: 502 });
  try {
    return await withDockerBox(row, async (p, ref) => {
      const config = vmAgentCurlConfig({ path, method, token, body, timeoutS: Math.ceil(timeoutMs / 1000) });
      // Through the provider: the container's labels are checked before it gets the token.
      // docker exec waits a little longer than curl (`max-time`), so curl's own timeout answers first.
      const r = await p.exec(ref, ["sh", "-c", VM_AGENT_CALL_SCRIPT], config, timeoutMs + 10_000);
      if (r.code !== 0 && !r.stdout.trim()) {
        console.warn("[docker] call into the box failed", { vmId, path, code: r.code, stderr: r.stderr.slice(0, 300) });
        return Response.json({ error: "The agent did not answer." }, { status: 502 });
      }
      const parsed = parseCallOutput(r.stdout);
      // A status a Response cannot carry (1xx), clamped; a null-body status (204, 205, 304) with none.
      const status = Math.min(599, Math.max(200, parsed.status));
      const empty = status === 204 || status === 205 || status === 304;
      return new Response(empty ? null : new Uint8Array(parsed.body), { status, headers: { "Content-Type": parsed.contentType } });
    });
  } catch (error) {
    const said = error instanceof ProvisioningError || error instanceof DockerHostError;
    return Response.json({ error: said ? (error as Error).message : "The agent's Docker host could not be reached." }, { status: 502 });
  }
}
