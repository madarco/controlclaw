import "server-only";
import { ansibleSourceRow } from "@/app/(vm)/lib/provisioning";
import { BASE_IMAGE_CHOICE, boxImageCandidates } from "./docker-box";
import { isLocalRegistry, registryPlatforms } from "./docker-box.server";
import type { BoxImagePlatforms } from "./docker-arch";
import type { DockerTarget } from "./docker-target.server";

/**
 * The images a new box may be created from, in order (`boxImageCandidates`; the host takes the first
 * one the registry serves for its platform, `ensureFirstPublishedImage`): `DOCKER_BOX_IMAGE`, else the
 * image of the release of the commit an Update installs now, read as the update dialogs read it
 * (GitHub, cached).
 */
export async function chooseBoxImage(): Promise<{ images: string[]; override: boolean } | { problem: string }> {
  const override = process.env.DOCKER_BOX_IMAGE;
  if (override?.trim()) {
    const chosen = boxImageCandidates(null, null, override);
    return "problem" in chosen ? chosen : { ...chosen, override: true };
  }
  const { updateAvailableFor } = await import("@/app/(vm)/lib/update-available.server");
  const { releasesAt } = await import("@/app/(vm)/lib/releases.server");
  const source = ansibleSourceRow({ secured: true });
  const view = await updateAvailableFor({ ansibleSource: source, software: null });
  // The earlier releases, for a release made without its image (the same cached read).
  const releases = view.commit ? await releasesAt(source.repoUrl, view.commit) : null;
  // The view's reason is about the commit lookup only when there is no target; with one, it is about
  // the box's own version (a new box has none), not why the release could not be read.
  const chosen = boxImageCandidates(view.toVersion ?? null, releases?.map((r) => r.version) ?? null, undefined, view.commit ? null : view.reason);
  return "problem" in chosen ? chosen : { ...chosen, override: false };
}

/**
 * For the host check: the image a create would use and its platforms, read from the registry, not
 * pulled. The first candidate the registry serves, as a create takes it. Null when there is nothing to
 * say (no release known, `DOCKER_BOX_IMAGE=base`, which is built on the host). Platforms null: not
 * read, and the create finds out from its pull. It never fails the check.
 *
 * `remote`: the host is a server over SSH. `docker manifest inspect` runs on the console's machine, so
 * an image on `localhost` would be read from the console's own registry, not the host's: not read.
 */
export async function boxImageForCheck(t: DockerTarget, platform: string | null, o: { remote?: boolean } = {}): Promise<BoxImagePlatforms | null> {
  let chosen: Awaited<ReturnType<typeof chooseBoxImage>>;
  try {
    chosen = await chooseBoxImage();
  } catch (error) {
    console.warn("[docker] could not tell which box image a create would use", { error });
    return null;
  }
  if ("problem" in chosen || chosen.images[0] === BASE_IMAGE_CHOICE) return null;
  // The first served image with no build for this host: said when no candidate has one.
  let without: BoxImagePlatforms | null = null;
  for (const image of chosen.images) {
    if (o.remote && isLocalRegistry(image)) return { image, platforms: null, override: chosen.override };
    const platforms = await registryPlatforms(t, image);
    // Not served, or served with no build for this host: a create goes on to an earlier release's.
    if (platforms === "missing") continue;
    if (platforms === "denied" || platforms === null) return { image, platforms: null, override: chosen.override };
    if (platform && !platforms.includes(platform)) {
      without ??= { image, platforms, override: chosen.override };
      continue;
    }
    return { image, platforms, override: chosen.override };
  }
  return without ?? { image: chosen.images[0], platforms: null, override: chosen.override };
}
