/**
 * Unit tests for boxes in Docker as data (docs/plans/docker-provider.md §3): names, labels, the
 * container's arguments, the tar of first-boot files, the first-boot script, the call into a box.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/docker"
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ADDRESS,
  BASE_IMAGE_DOCKERFILE,
  FIRST_BOOT,
  LABEL,
  addressIn,
  boxLabels,
  containerName,
  containerVars,
  createArgs,
  curlConfigString,
  firstBootScript,
  labelFilters,
  memoryMbFor,
  nextAgentAddress,
  orgNetworks,
  parseCallOutput,
  tarOf,
  cpusFor,
  egressDue,
  FIRST_BOOT_LIMIT_MS,
  PIDS_LIMIT,
  VM_AGENT_CALL_SCRIPT,
  vmAgentCurlConfig,
} from "./docker-box";

test("names: per install, per organization, short", () => {
  assert.equal(containerName("k2m9X7qa-more", "atlas"), "cc-k2m9x7qa-atlas");
  assert.deepEqual(orgNetworks("k2m9x7qa", "org_ABCdef123456"), { agents: "cc-k2m9x7qa-orgabcde-agents", outside: "cc-k2m9x7qa-orgabcde-outside" });
});

test("labels and their filters", () => {
  const l = boxLabels({ installId: "inst", organizationId: "org", vmId: "vm1", role: "agent" });
  assert.deepEqual(l, { [LABEL.managedBy]: "controlclaw", [LABEL.install]: "inst", [LABEL.org]: "org", [LABEL.vm]: "vm1", [LABEL.role]: "agent" });
  assert.deepEqual(labelFilters({ a: "1" }), ["--filter", "label=a=1"]);
});

test("addresses: the firewall .2, the front proxy .254, agents from .10, none past .250", () => {
  assert.equal(addressIn("172.31.20.0/24", ADDRESS.firewall), "172.31.20.2");
  assert.equal(addressIn("172.31.20.0/24", ADDRESS.frontProxy), "172.31.20.254");
  assert.equal(nextAgentAddress("172.31.20.0/24", []), "172.31.20.10");
  assert.equal(nextAgentAddress("172.31.20.0/24", ["172.31.20.10", null, "172.31.20.11"]), "172.31.20.12");
  const all = Array.from({ length: 241 }, (_, i) => `172.31.20.${10 + i}`);
  assert.equal(nextAgentAddress("172.31.20.0/24", all), null);
  assert.equal(memoryMbFor(4), 4096);
  assert.equal(cpusFor(16), 8);
  assert.equal(cpusFor(16, 4), 4);
  assert.equal(cpusFor(4, 0), 2);
});

test("the container's arguments: the spike's profile, privileged only for Docker inside", () => {
  const base = { name: "cc-x-atlas", hostname: "atlas", image: "img:1", labels: { a: "1" }, network: "net-agents", ip: "172.31.20.10", memoryMb: 4096, cpus: cpusFor(4), pidsLimit: PIDS_LIMIT.agent };
  const args = createArgs(base);
  const joined = args.join(" ");
  for (const part of ["--cgroupns private", "--cap-add SYS_ADMIN", "--cap-add NET_ADMIN", "--security-opt apparmor=unconfined", "--device /dev/fuse", "--tmpfs /run", "--tmpfs /run/lock", "--memory 4096m", "--memory-swap 4096m", "--cpus 2", "--pids-limit 8192", "--restart unless-stopped", "--network net-agents", "--ip 172.31.20.10", "--label a=1"]) {
    assert.ok(joined.includes(part), part);
  }
  assert.ok(!args.includes("--privileged"));
  assert.ok(!args.includes("/dev/net/tun"));
  assert.equal(args.at(-1), "img:1");
  const inside = createArgs({ ...base, dockerInside: true });
  assert.ok(inside.includes("--privileged"));
  assert.ok(inside.join(" ").includes("--mount type=volume,dst=/var/lib/docker --mount type=volume,dst=/var/lib/containerd"));
  assert.ok(!inside.includes("SYS_ADMIN"));
  assert.ok(createArgs({ ...base, tun: true }).join(" ").includes("--device /dev/net/tun"));
});

test("the vars every box in Docker adds", () => {
  assert.deepEqual(containerVars({}), { controlclaw_in_container: "true", swap_size_mb: "0", controlclaw_uses_docker: "false", disk_encryption: "false" });
  assert.equal(containerVars({ dockerInside: true }).controlclaw_uses_docker, "true");
});

test("the base image: systemd as PID 1, the first-boot unit enabled", () => {
  assert.match(BASE_IMAGE_DOCKERFILE, /^FROM ubuntu:24\.04/);
  assert.ok(BASE_IMAGE_DOCKERFILE.includes("systemctl enable cc-first-boot.service"));
  assert.ok(BASE_IMAGE_DOCKERFILE.includes(`ConditionPathExists=!${FIRST_BOOT.done}`));
  assert.ok(BASE_IMAGE_DOCKERFILE.includes('ENTRYPOINT ["/usr/local/sbin/cc-container-init"]'));
});

test("the first-boot script: ansible-pull with the vars, reports, the marker only on success", () => {
  const s = firstBootScript({ repoUrl: "https://github.com/madarco/controlclaw-ansible.git", branch: "main", full: false, reports: true });
  assert.ok(s.includes(`ansible-pull -U 'https://github.com/madarco/controlclaw-ansible.git' -C 'main' playbook.yml -e @${FIRST_BOOT.vars}`));
  assert.ok(s.includes(`${FIRST_BOOT.reporter} started`));
  assert.ok(s.includes(`${FIRST_BOOT.reporter} finished $rc`));
  assert.ok(s.includes(`[ "$rc" -eq 0 ] && touch ${FIRST_BOOT.done}`));
  const quiet = firstBootScript({ repoUrl: "https://x/y.git", full: true, reports: false });
  assert.ok(quiet.includes("ansible-pull --full -U 'https://x/y.git' playbook.yml"));
  assert.ok(!quiet.includes(FIRST_BOOT.reporter));
  // A quote in the URL cannot end the argument.
  assert.ok(firstBootScript({ repoUrl: "https://x/a'b", full: false, reports: false }).includes(`'https://x/a'\\''b'`));
  execFileSync("bash", ["-n"], { input: s });
});

/** The entries of a ustar archive, from its headers (not from a tar listing, which differs between GNU tar and bsdtar). */
function tarEntries(buf: Buffer): { name: string; mode: number; uid: number; gid: number; uname: string; size: number }[] {
  const out = [];
  for (let at = 0; at + 512 <= buf.length; ) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o: number, n: number) => h.subarray(o, o + n).toString("latin1").split("\0")[0];
    const num = (o: number, n: number) => parseInt(str(o, n).trim() || "0", 8);
    const size = num(124, 12);
    out.push({ name: str(0, 100), mode: num(100, 8), uid: num(108, 8), gid: num(116, 8), uname: str(265, 32), size });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

test("the tar of first-boot files: root's, with their modes, and tar itself extracts it", () => {
  const tar = tarOf([
    { path: "/root/cc-ansible-vars.json", content: '{"a":"b"}', mode: 0o600 },
    { path: "/usr/local/bin/cc-provision-report", content: "#!/bin/sh\necho hi\n", mode: 0o700 },
  ]);
  assert.deepEqual(tarEntries(tar), [
    { name: "root/cc-ansible-vars.json", mode: 0o600, uid: 0, gid: 0, uname: "root", size: 9 },
    { name: "usr/local/bin/cc-provision-report", mode: 0o700, uid: 0, gid: 0, uname: "root", size: 18 },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "cc-tar-test-"));
  try {
    execFileSync("tar", ["-xf", "-", "-C", dir], { input: tar });
    assert.equal(readFileSync(join(dir, "root/cc-ansible-vars.json"), "utf8"), '{"a":"b"}');
    assert.equal(statSync(join(dir, "usr/local/bin/cc-provision-report")).mode & 0o777, 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => tarOf([{ path: "/root/../etc/x", content: "", mode: 0o600 }]));
});

test("the call into a box: the token and body on curl's stdin, the status on the last line", () => {
  const c = vmAgentCurlConfig({ path: "/status", method: "POST", token: "tok.en", body: { a: 'say "hi"\n' }, timeoutS: 30 });
  assert.ok(c.includes('url = "http://127.0.0.1:3102/status"'));
  assert.ok(c.includes('header = "Authorization: Bearer tok.en"'));
  assert.ok(c.includes(`data-binary = ${curlConfigString(JSON.stringify({ a: 'say "hi"\n' }))}`));
  assert.ok(c.includes("max-time = 30"));
  assert.ok(c.split("\n").includes("globoff"));
  assert.throws(() => vmAgentCurlConfig({ path: '/x" -o /etc/passwd', method: "GET", token: "t", timeoutS: 1 }));
  assert.throws(() => vmAgentCurlConfig({ path: "status", method: "GET", token: "t", timeoutS: 1 }));
  const ok = parseCallOutput(`200 application/json\n${Buffer.from('{"ok":true}').toString("base64")}`);
  assert.deepEqual([ok.status, ok.contentType, ok.body.toString()], [200, "application/json", '{"ok":true}']);
  const none = parseCallOutput("000 \n");
  assert.deepEqual([none.status, none.body.length], [502, 0]);
  assert.equal(curlConfigString('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
});

const hasCurl = (() => {
  try {
    execFileSync("curl", ["--version"]);
    execFileSync("sh", ["-c", "command -v base64 && command -v mktemp"]);
    return true;
  } catch {
    return false;
  }
})();

test("the call script, run by sh and curl: the status, the content type and the bytes come back whole", { skip: !hasCurl }, async () => {
  const { createServer } = await import("node:http");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
  const seen: { auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body });
      if (req.url === "/thumb") {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        res.end(png);
      } else {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const run = (path: string, body?: unknown) => {
    const config = vmAgentCurlConfig({ path, method: body === undefined ? "GET" : "POST", token: 'to"ken', body, timeoutS: 5 }).replace(":3102", `:${port}`);
    return new Promise<string>((resolve, reject) =>
      execFile("sh", ["-c", VM_AGENT_CALL_SCRIPT], { encoding: "latin1" }, (e, stdout) => (e && !stdout ? reject(e) : resolve(stdout))).stdin!.end(config),
    );
  };
  try {
    const img = parseCallOutput(await run("/thumb"));
    assert.equal(img.status, 200);
    assert.equal(img.contentType, "image/jpeg");
    assert.ok(img.body.equals(png));
    const posted = parseCallOutput(await run("/apply", { a: 'say "hi"' }));
    assert.equal(posted.status, 201);
    assert.equal(posted.body.toString(), '{"ok":true}');
    assert.equal(seen[1].auth, 'Bearer to"ken');
    assert.equal(seen[1].body, JSON.stringify({ a: 'say "hi"' }));
  } finally {
    server.close();
  }
});

test("egress: due once past the first boot, a timeout after it ran too long, never once locked", () => {
  const now = Date.now();
  const row = (o: Partial<Parameters<typeof egressDue>[0]>) => ({ provider: "docker", role: "openclaw", status: "running", createdAt: new Date(now - 60_000), docker: {}, ...o });
  assert.equal(egressDue(row({})), "lock");
  assert.equal(egressDue(row({ status: "error" })), "lock");
  assert.equal(egressDue(row({ status: "off" })), "lock");
  assert.equal(egressDue(row({ status: "initializing" })), null);
  assert.equal(egressDue(row({ status: "initializing", createdAt: new Date(now - FIRST_BOOT_LIMIT_MS - 1000) }), now), "timeout");
  assert.equal(egressDue(row({ docker: { egressLocked: true } })), null);
  assert.equal(egressDue(row({ role: "mitm" })), null);
  assert.equal(egressDue(row({ provider: "hetzner" })), null);
  assert.equal(egressDue(row({ status: "deleting" })), null);
});

test("the egress sweep is on every self-hosted console, Docker switch or not, and never in the cloud", async () => {
  const { dockerCronJobs, DOCKER_EGRESS_JOB, DOCKER_FRONT_PROXY_JOB, DOCKER_CERTS_JOB } = await import("./docker.cron");
  assert.deepEqual(Object.keys(dockerCronJobs({ SELF_HOSTED: "true" } as unknown as NodeJS.ProcessEnv)), [DOCKER_EGRESS_JOB, DOCKER_FRONT_PROXY_JOB, DOCKER_CERTS_JOB]);
  assert.deepEqual(Object.keys(dockerCronJobs({ SELF_HOSTED: "true", DOCKER_AGENTS_ENABLED: "false" } as unknown as NodeJS.ProcessEnv)), [DOCKER_EGRESS_JOB, DOCKER_FRONT_PROXY_JOB, DOCKER_CERTS_JOB]);
  assert.deepEqual(dockerCronJobs({} as unknown as NodeJS.ProcessEnv), {});
  assert.deepEqual(dockerCronJobs({ SELF_HOSTED: "true", VERCEL_ENV: "production" } as unknown as NodeJS.ProcessEnv), {});
});

test("egress: a row left in deleting for good is due; a delete in progress is not", () => {
  const now = Date.now();
  const row = (updatedAt: Date) => ({ provider: "docker", role: "openclaw", status: "deleting", createdAt: new Date(now - 3 * 60 * 60_000), updatedAt, docker: {} });
  assert.equal(egressDue(row(new Date(now - 60_000)), now), null);
  assert.equal(egressDue(row(new Date(now - 2 * 60 * 60_000)), now), "lock");
});

test("egress: a deleting row whose first try failed stays due, though that write moved updatedAt", () => {
  const now = Date.now();
  const row = { provider: "docker", role: "openclaw", status: "deleting", createdAt: new Date(now - 3 * 60 * 60_000), updatedAt: new Date(now - 60_000), docker: { egressPendingSince: new Date(now - 60_000).toISOString() } };
  assert.equal(egressDue(row, now), "lock");
});

test("the box image: DOCKER_BOX_IMAGE, else the release a new box gets, then earlier ones down to 1.57.0", async () => {
  const { boxImageCandidates, BOX_IMAGE_REPO } = await import("./docker-box");
  const img = (v: string) => `${BOX_IMAGE_REPO}:${v}`;
  assert.deepEqual(boxImageCandidates("1.57.0", ["1.57.0", "1.56.2"], undefined), { images: [img("1.57.0")] });
  // Newest first, nothing above the target, nothing below 1.57.0, no date-named entries.
  assert.deepEqual(boxImageCandidates("1.58.3", ["1.59.0", "1.58.3", "1.58.0", "Build x", "1.57.1", "1.57.0", "1.56.2"], ""), {
    images: [img("1.58.3"), img("1.58.0"), img("1.57.1"), img("1.57.0")],
  });
  assert.deepEqual(boxImageCandidates("1.58.0", null, undefined), { images: [img("1.58.0")] });
  // The five newest at most.
  const many = Array.from({ length: 12 }, (_, i) => `1.${57 + i}.0`);
  assert.deepEqual(boxImageCandidates("1.68.0", many, undefined), { images: ["1.68.0", "1.67.0", "1.66.0", "1.65.0", "1.64.0"].map(img) });
  assert.deepEqual(boxImageCandidates(null, null, " registry.example/box:dev "), { images: ["registry.example/box:dev"] });
  assert.deepEqual(boxImageCandidates("1.40.0", null, "base"), { images: ["base"] });
  assert.deepEqual(boxImageCandidates(null, null, " Base "), { images: ["base"] });
  const early = (boxImageCandidates("1.56.2", null, undefined) as { problem: string }).problem;
  assert.match(early, /^The release new agents get, 1\.56\.2, has no box image: agents in Docker need release 1\.57\.0 or later\. A release reaches new agents a day after it is made, as it reaches updates\.$/);
  // The reason's first sentence only: "Try again in a minute" said once.
  const limited = (boxImageCandidates(null, null, undefined, "GitHub is limiting how often the console can check. Try again in a minute.") as { problem: string }).problem;
  assert.match(limited, /could not tell which release new agents get \(GitHub is limiting how often the console can check\), so .*DOCKER_BOX_IMAGE/);
  assert.equal(limited.match(/Try again in a minute/g)?.length, 1);
  // A target with no releases file is named by its date: no release, no image.
  assert.ok("problem" in boxImageCandidates("Build 2026-12-04", null, undefined));
});

test("what reads as an image the registry does not serve", async () => {
  const { notPublished } = await import("./docker-box.server");
  // A tag the registry does not have: an earlier one may be there.
  assert.equal(notPublished("Error response from daemon: manifest unknown"), "tag");
  assert.equal(notPublished("Error response from daemon: manifest for ghcr.io/madarco/controlclaw-box:1.58.0 not found: manifest unknown"), "tag");
  // The containerd image store (Docker 29's default), as Docker 29.7.2 prints it (review 904b).
  assert.equal(notPublished('Error response from daemon: failed to resolve reference "ghcr.io/madarco/controlclaw-box:0.0.0-nope": ghcr.io/madarco/controlclaw-box:0.0.0-nope: not found'), "tag");
  assert.equal(notPublished("Error response from daemon: error from registry: denied\ndenied"), "package");
  // As this box's Docker 29.1.3 (classic store) prints a package that does not exist, or one not public.
  assert.equal(notPublished('Error response from daemon: Head "https://ghcr.io/v2/madarco/controlclaw-does-not-exist-f7/manifests/1.0.0": denied'), "package");
  // containerd's DNS failure is not the registry's answer.
  assert.equal(notPublished('Error response from daemon: failed to resolve reference "ghcr.io/madarco/controlclaw-box:1.58.0": failed to do request: Head "https://ghcr.io/v2/madarco/controlclaw-box/manifests/1.58.0": dial tcp: lookup ghcr.io on 127.0.0.53:53: no such host'), null);
  // A manifest for another platform is not a missing tag.
  assert.equal(notPublished("Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries"), null);
  // The whole package refused (private, or missing): no other tag is asked for.
  assert.equal(notPublished("Error response from daemon: denied"), "package");
  assert.equal(notPublished("Error response from daemon: Head \"https://ghcr.io/v2/x/manifests/1.58.0\": unauthorized"), "package");
  assert.equal(notPublished("Error response from daemon: pull access denied for x, repository does not exist or may require 'docker login': denied: requested access to the resource is denied"), "package");
  // Not the registry's answer about the image.
  assert.equal(notPublished("Cannot connect to the Docker daemon: dial unix /var/run/docker.sock: connect: no such file or directory"), null);
  assert.equal(notPublished("Error response from daemon: Get \"https://ghcr.io/v2/\": dial tcp: lookup ghcr.io: not found"), null);
  assert.equal(notPublished("permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Head \"http://%2Fvar%2Frun%2Fdocker.sock/_ping\": dial unix /var/run/docker.sock: connect: permission denied"), null);
});

test("a Docker host's architecture: amd64 and arm64, when the box image has a build for it", async () => {
  const { hostArchProblem } = await import("./docker-box");
  const { platformOf, isOldArchRefusal } = await import("./docker-arch");
  for (const a of ["x86_64", "amd64", "aarch64", "arm64", null]) assert.equal(hostArchProblem(a), null, String(a));
  assert.equal(hostArchProblem("s390x"), "The server is s390x. ControlClaw's box image is built for amd64 and arm64 only, so agents cannot run there.");
  assert.equal(platformOf("AARCH64"), "arm64");
  assert.equal(platformOf("x86_64"), "amd64");
  const release = (platforms: string[] | null) => ({ image: "ghcr.io/madarco/controlclaw-box:1.57.0", platforms, override: false });
  assert.equal(
    hostArchProblem("aarch64", release(["amd64"])),
    "The box image has no arm64 build yet, so agents can't start here. Use an amd64 server, or wait for a release with an arm64 build.",
  );
  assert.equal(hostArchProblem("aarch64", release(["amd64", "arm64"])), null);
  // Not read: the create's pull decides.
  assert.equal(hostArchProblem("aarch64", release(null)), null);
  assert.equal(hostArchProblem("x86_64", release(["amd64"])), null);
  assert.match(hostArchProblem("x86_64", { image: "me/box:1", platforms: ["arm64"], override: true })!, /^The box image me\/box:1 has no amd64 build, so agents can't start here\. Set DOCKER_BOX_IMAGE to an image with an amd64 build, or use an arm64 server\.$/);
  assert.ok(isOldArchRefusal("The server is arm64. ControlClaw's box image is built for amd64 (x86_64) only for now, so agents cannot run there. Use an amd64 server."));
  assert.ok(!isOldArchRefusal("Docker there is 27.5.1."));
  // Only the image's platforms: advice, never a reason to refuse a create.
  const { isPlatformRefusal, imagePlatformProblem } = await import("./docker-arch");
  const boxImage = { image: "me/box:1", platforms: ["amd64"], override: true };
  assert.ok(isPlatformRefusal({ ok: false, arch: "aarch64", boxImage, problem: imagePlatformProblem("arm64", "me/box:1", true) }));
  assert.ok(!isPlatformRefusal({ ok: false, arch: "aarch64", boxImage, problem: "Docker there is 27.5.1." }));
  assert.ok(!isPlatformRefusal({ ok: false, arch: "s390x", boxImage, problem: hostArchProblem("s390x") }));
  assert.ok(!isPlatformRefusal({ ok: true, arch: "aarch64", boxImage, problem: null }));
  // A check stored before the Private cloud page keeps the sentence of then.
  assert.ok(
    isPlatformRefusal({
      ok: false,
      arch: "aarch64",
      boxImage,
      problem: "The server is arm64, and the box image me/box:1 has no arm64 build. Set DOCKER_BOX_IMAGE to an image with an arm64 build, or use an amd64 server.",
    }),
  );
});

test("a pull refused for the host's platform, in both image stores' words", async () => {
  const { noMatchingPlatform } = await import("./docker-box.server");
  // As Docker 29.1.3 (classic store) and docker:29-dind (containerd store) print it, measured on this box.
  assert.equal(noMatchingPlatform("Error response from daemon: no matching manifest for linux/arm64/v8 in the manifest list entries"), "arm64");
  assert.equal(noMatchingPlatform("no matching manifest for linux/amd64 in the manifest list entries"), "amd64");
  assert.equal(noMatchingPlatform("Error response from daemon: no matching manifest for linux/amd64/v4 in the manifest list entries: no match for platform in manifest: not found"), "amd64");
  // Docker 29.10.1 (containerd store) on a Hetzner cax41, pulling 1.57.0's amd64-only index (2026-12-04).
  assert.equal(noMatchingPlatform("Error response from daemon: no matching manifest for linux/arm64/v8.2 in the manifest list entries: no match for platform in manifest: not found"), "arm64");
  assert.equal(noMatchingPlatform("Error response from daemon: manifest unknown"), null);
});

test("the platforms in docker manifest inspect --verbose: an index, one manifest, attestations left out", async () => {
  const { parseManifestPlatforms } = await import("./docker-box.server");
  // As Docker 29.1.3's CLI printed it for an index of two, and for one plain manifest.
  const index = JSON.stringify([
    { Ref: "r", Descriptor: { platform: { architecture: "amd64", os: "linux" } } },
    { Ref: "r", Descriptor: { platform: { architecture: "arm64", os: "linux", variant: "v8" } } },
    { Ref: "r", Descriptor: { platform: { architecture: "unknown", os: "unknown" } } },
  ]);
  assert.deepEqual(parseManifestPlatforms(index), ["amd64", "arm64"]);
  assert.deepEqual(parseManifestPlatforms(JSON.stringify({ Ref: "r", Descriptor: { platform: { architecture: "arm64", os: "linux", variant: "v8" } } })), ["arm64"]);
  assert.equal(parseManifestPlatforms(JSON.stringify({ Ref: "r", Descriptor: {} })), null);
  assert.equal(parseManifestPlatforms("not json"), null);
});
