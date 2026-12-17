import type { operations } from "@controlclaw/hetzner-cloud";
import { HetznerApiError, assertOwned, hcloudFetch, powerOffServer, powerOnServer } from "./hetzner";
import {
  HETZNER_SNAPSHOT_EUR_PER_GB_MONTH,
  HETZNER_SNAPSHOT_PRICE_CHECKED,
  estimateMonthlyCost,
  labelsMatchScope,
  snapshotLabelSelector,
  type CreateSnapshotResult,
  type SnapshotCost,
  type SnapshotProvider,
  type SnapshotRef,
  type SnapshotState,
  type SnapshotVm,
} from "./snapshot-provider";

/**
 * Whole-server snapshots on Hetzner Cloud. The boxes use the server's local disk and no volumes, so
 * one image is the whole box: `POST /servers/{id}/actions/create_image` with `type: snapshot`, which
 * Hetzner keeps independently of the server and bills per GB per month.
 *
 * Two rules run through everything here:
 *
 * 1. **Never act on an image we did not record.** Several control planes can share one Hetzner project, and
 *    the project also holds the `controlclaw-base` build cache and hand-made images. Every list goes
 *    out with a label selector built from ids in our database, and every delete and restore re-reads
 *    the image and checks its labels against the scope it was asked for.
 * 2. **Nothing blocks a request.** `create_image` and `rebuild_server` return a Hetzner action; the
 *    Inngest functions in `lib/inngest/` poll it.
 */

type ImageJson = operations["get_image"]["responses"]["200"]["content"]["application/json"]["image"];
type CreateImageResponse = operations["create_server_image"]["responses"]["201"]["content"]["application/json"];
type ListImagesResponse = operations["list_images"]["responses"]["200"]["content"]["application/json"];
type RebuildResponse = operations["rebuild_server"]["responses"]["201"]["content"]["application/json"];
type GetServerResponse = operations["get_server"]["responses"]["200"]["content"]["application/json"];

/**
 * Cloud-init handed to a rebuild. The image already holds a fully provisioned box — its keys, its
 * pinned Ansible ref, OpenClaw itself — so the last thing a restore should do is re-run the original
 * provisioning with a bootstrap token that was consumed months ago. Hetzner re-uses the server's
 * previous `user_data` when the rebuild does not name any, so a restore names this instead.
 *
 * Hetzner's metadata keeps the same instance id across a rebuild, so cloud-init normally treats the
 * box as the same instance and skips its per-instance modules anyway. This is the belt to that
 * braces: if it ever does decide the instance is new, the worst it can do is touch a file.
 */
const RESTORE_CLOUD_INIT = `#cloud-config
# Restored from a ControlClaw snapshot. The image is already provisioned; do not provision again.
runcmd:
  - touch /root/controlclaw-restored
`;

function imageState(image: NonNullable<ImageJson>): SnapshotState {
  return {
    providerImageId: String(image.id),
    // Hetzner: `creating` while it copies, `available` when usable, `unavailable` when it gave up.
    status: image.status === "available" ? "ready" : image.status === "creating" ? "creating" : "failed",
    sizeGb: image.image_size ?? null,
    createdAt: image.created ?? null,
    labels: (image.labels ?? {}) as Record<string, string>,
  };
}

/** `getSnapshot` has to tell "gone" from "broken": a deleted image is a 404, not an error. */
async function getImage(imageId: string): Promise<NonNullable<ImageJson> | "missing"> {
  try {
    const res = await hcloudFetch<{ image?: ImageJson }>(`/images/${encodeURIComponent(imageId)}`);
    return res.image ?? "missing";
  } catch (error) {
    if (error instanceof HetznerApiError && error.status === 404) return "missing";
    throw error;
  }
}

/**
 * Re-read the image and refuse unless its labels name the organization, the box and the environment
 * we were asked to act on. This is the guard that keeps a dev control plane from deleting or
 * restoring a production image, however an id reached it.
 */
async function requireScopedImage(ref: SnapshotRef): Promise<NonNullable<ImageJson>> {
  const image = await getImage(ref.providerImageId);
  if (image === "missing") throw new Error(`Snapshot ${ref.providerImageId} no longer exists at Hetzner`);
  if (!labelsMatchScope((image.labels ?? {}) as Record<string, string>, ref)) {
    throw new Error(
      `Snapshot ${ref.providerImageId} is not this environment's image for ${ref.vmId} — refusing to touch it`,
    );
  }
  return image;
}

export const hetznerSnapshotProvider: SnapshotProvider = {
  id: "hetzner",

  async createSnapshot(vm: SnapshotVm, opts): Promise<CreateSnapshotResult> {
    await assertOwned("servers", vm.providerServerId, "snapshot");
    const res = await hcloudFetch<CreateImageResponse>(`/servers/${vm.providerServerId}/actions/create_image`, {
      method: "POST",
      body: JSON.stringify({
        // `snapshot`, not `backup`: a backup image is bound to the server and dies with it, and a
        // pre-delete snapshot exists precisely to outlive the server.
        type: "snapshot",
        description: opts.label,
        labels: opts.labels,
      }),
    });
    const image = res.image;
    if (!image) throw new Error("Hetzner accepted the snapshot but returned no image");
    return {
      providerImageId: String(image.id),
      providerActionId: res.action?.id != null ? String(res.action.id) : null,
      status: imageState(image).status,
    };
  },

  async listSnapshots(scope): Promise<SnapshotState[]> {
    const selector = snapshotLabelSelector(scope);
    const res = await hcloudFetch<ListImagesResponse>(
      `/images?type=snapshot&label_selector=${encodeURIComponent(selector)}&sort=created:desc&per_page=50`,
    );
    return (res.images ?? []).map((image) => imageState(image));
  },

  async getSnapshot(ref): Promise<SnapshotState | "missing"> {
    const image = await getImage(ref.providerImageId);
    // `"missing"` means exactly one thing: the provider 404'd, the image is gone, the bill has
    // stopped. An image whose labels disagree with the row is a different and worse situation — it
    // exists, it is billing, and it is not ours to touch — so it throws rather than being folded
    // into "gone", which would leave the row saying the image was deleted when it was not.
    if (image === "missing") return "missing";
    if (!labelsMatchScope((image.labels ?? {}) as Record<string, string>, ref)) {
      throw new Error(
        `Snapshot ${ref.providerImageId} is not this environment's image for ${ref.vmId} — refusing to touch it`,
      );
    }
    return imageState(image);
  },

  async deleteSnapshot(ref): Promise<void> {
    const image = await requireScopedImage(ref);
    await hcloudFetch(`/images/${image.id}`, { method: "DELETE" });
  },

  async restoreInPlace(vm, ref): Promise<{ providerActionId: string | null }> {
    const image = await requireScopedImage(ref);
    if (image.status !== "available") {
      throw new Error(`Snapshot ${ref.providerImageId} is ${image.status}; only an available image can be restored`);
    }
    // Rebuilding overwrites the whole disk: a self-hosted console does it only to a server it made.
    await assertOwned("servers", vm.providerServerId, "rebuild");
    const res = await hcloudFetch<RebuildResponse>(`/servers/${vm.providerServerId}/actions/rebuild`, {
      method: "POST",
      body: JSON.stringify({ image: String(image.id), user_data: RESTORE_CLOUD_INIT }),
    });
    return { providerActionId: res.action?.id != null ? String(res.action.id) : null };
  },

  async serverBusy(vm): Promise<{ busy: boolean; reason: string | null }> {
    const res = await hcloudFetch<GetServerResponse>(`/servers/${vm.providerServerId}`);
    const server = res.server;
    if (!server) return { busy: true, reason: "Hetzner does not know this server any more" };
    // Hetzner locks a server for the length of an action it is running (imaging, rebuilding,
    // resizing). Starting a second one gets a `locked` error, so check before, not after.
    if (server.locked) return { busy: true, reason: "Hetzner is already running an action on this server" };
    return { busy: false, reason: null };
  },

  async stopServer(vm): Promise<void> {
    await powerOffServer(vm.providerServerId);
  },

  async startServer(vm): Promise<void> {
    await powerOnServer(vm.providerServerId);
  },

  describeCost(snapshot): SnapshotCost {
    const sizeGb = snapshot.sizeGb ?? 0;
    return {
      sizeGb,
      monthlyCost: estimateMonthlyCost(sizeGb, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH),
      currency: "EUR",
      pricePerGbMonth: HETZNER_SNAPSHOT_EUR_PER_GB_MONTH,
      note: `Hetzner bills snapshots at EUR ${HETZNER_SNAPSHOT_EUR_PER_GB_MONTH}/GB/month, excluding VAT (price checked ${HETZNER_SNAPSHOT_PRICE_CHECKED}).`,
    };
  },
};
