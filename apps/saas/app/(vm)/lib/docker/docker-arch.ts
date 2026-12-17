/**
 * The box image's architectures (docs/ops/box-image.md), with no other import: the New agent dialog
 * reads it too.
 *
 * A release's image is one index with an amd64 and an arm64 platform (from 1.58.0; 1.57.0 is amd64
 * only). A host can run agents when the image a create would use has its platform. The amd64 image
 * must never start on an arm64 host: under emulation (Rosetta on a Mac) systemd starts and every
 * service it starts exits 255.
 */

/** The platforms a box image is built for. */
export const BOX_PLATFORMS = ["amd64", "arm64"] as const;

/** Docker's name for an architecture, as `docker info` (`x86_64`, `aarch64`) or an image (`amd64`, `arm64`) says it. */
export function platformOf(arch: string | null | undefined): string | null {
  const a = arch?.trim().toLowerCase();
  if (!a) return null;
  if (a === "x86_64" || a === "amd64") return "amd64";
  if (a === "aarch64" || a === "arm64") return "arm64";
  return a;
}

/**
 * The box image a create on this host would use, as the host check read it from the registry
 * (`docker manifest inspect`, no pull). `platforms` is null when it could not be read: the create
 * then finds out from the pull itself.
 */
export type BoxImagePlatforms = {
  image: string;
  platforms: string[] | null;
  /** The operator's `DOCKER_BOX_IMAGE`, not the release's. */
  override: boolean;
};

/** Why `image` cannot run on a `platform` host, as the page, the tools, New agent and a create say it. */
export function imagePlatformProblem(platform: string, image: string, override: boolean): string {
  const other = platform === "arm64" ? "an amd64" : "an arm64";
  return override
    ? `The box image ${image} has no ${platform} build, so agents can't start here. Set DOCKER_BOX_IMAGE to an image with ${an(platform)} build, or use ${other} server.`
    : `The box image has no ${platform} build yet, so agents can't start here. Use ${other} server, or wait for a release with ${an(platform)} build.`;
}

const an = (word: string) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;

/** The sentence `imagePlatformProblem` said before the Private cloud page (a check stored then keeps it). */
function oldImagePlatformProblem(platform: string, image: string, override: boolean): string {
  const other = platform === "arm64" ? "an amd64" : "an arm64";
  const fix = override ? `Set DOCKER_BOX_IMAGE to an image with ${an(platform)} build` : `Check the server again once a release has ${an(platform)} image`;
  return `The server is ${platform}, and the box image ${image} has no ${platform} build. ${fix}, or use ${other} server.`;
}

/**
 * Why a Docker host cannot run agents, or null. Without `boxImage` (a create, before its pull), only
 * an architecture no box image is built for. With it, also an image that has no build for the host.
 */
export function hostArchProblem(arch: string | null | undefined, boxImage?: BoxImagePlatforms | null): string | null {
  const platform = platformOf(arch);
  if (!platform) return null;
  if (!(BOX_PLATFORMS as readonly string[]).includes(platform)) {
    return `The server is ${platform}. ControlClaw's box image is built for amd64 and arm64 only, so agents cannot run there.`;
  }
  if (boxImage?.platforms && !boxImage.platforms.includes(platform)) return imagePlatformProblem(platform, boxImage.image, boxImage.override);
  return null;
}

/** The sentence a check made before arm64 hosts were supported kept. Such a host is checked again. */
export function isOldArchRefusal(problem: string | null | undefined): boolean {
  return !!problem && problem.includes("box image is built for amd64 (x86_64) only for now");
}

/** On Docker Desktop, its virtual machine's memory in GB ("16", "7.5"); null anywhere else. */
export function desktopMemoryGb(check: { desktopMemoryBytes?: number | null } | null | undefined): string | null {
  const bytes = check?.desktopMemoryBytes;
  return bytes ? (bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, "") : null;
}

/**
 * The lines a check adds beside ready or not: on Docker Desktop, the memory of its virtual machine,
 * which every agent and the firewall there share. Docker Desktop's own settings (Resources) change it.
 */
export function checkNotes(check: { desktopMemoryBytes?: number | null } | null | undefined): string[] {
  const gb = desktopMemoryGb(check);
  if (!gb) return [];
  return [`This is Docker Desktop: the agents and the firewall share its virtual machine's ${gb} GB of memory. Change it in Docker Desktop's settings, under Resources.`];
}

/**
 * A check whose only problem is that the box image it read has no build for the host: advice for the
 * pages, never a reason to refuse a create (the create's pull decides). A check stored before the
 * read became advice kept it as `ok: false`.
 */
export function isPlatformRefusal(check: { ok: boolean; problem: string | null; arch: string | null; boxImage?: BoxImagePlatforms | null } | null | undefined): boolean {
  if (!check || check.ok || !check.boxImage?.platforms || !check.problem || hostArchProblem(check.arch)) return false;
  const platform = platformOf(check.arch);
  const old = platform ? oldImagePlatformProblem(platform, check.boxImage.image, check.boxImage.override) : null;
  return check.problem === hostArchProblem(check.arch, check.boxImage) || check.problem === old;
}
