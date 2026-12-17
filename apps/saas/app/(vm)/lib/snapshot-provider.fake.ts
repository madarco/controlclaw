import {
  estimateMonthlyCost,
  labelsMatchScope,
  snapshotLabels,
  type CreateSnapshotResult,
  type SnapshotCost,
  type SnapshotProvider,
  type SnapshotRef,
  type SnapshotState,
  type SnapshotVm,
} from "./snapshot-provider";

/**
 * An in-memory `SnapshotProvider` for the tests. It is deliberately strict where a real provider is
 * strict: it holds labels, it refuses a delete or a restore whose scope does not match those labels,
 * and a new image starts `creating` until the test says otherwise. That is what makes the scoping
 * and refusal rules testable without touching Hetzner.
 *
 * Not test-only by accident: it also stands in for the provider in the tsx e2e script, so the same
 * orchestration code runs against it.
 */
export type FakeImage = SnapshotState & { deleted: boolean; serverId: number };

export class FakeSnapshotProvider implements SnapshotProvider {
  readonly id = "hetzner" as const;
  readonly images = new Map<string, FakeImage>();
  /** Every call, in order, so a test can assert what the orchestration asked the provider to do. */
  readonly calls: string[] = [];
  /** Server ids the fake believes are powered off. */
  readonly stopped = new Set<number>();
  /** Set to make the next `serverBusy` say the box is busy. */
  busy: string | null = null;
  /** Set to make `createSnapshot` throw, to exercise the failure paths. */
  createFails: string | null = null;
  /**
   * Answer `ready` straight away. No Hetzner call does, but the interface allows it and a provider
   * that did would otherwise skip everything the poller does.
   */
  createReturnsReady = false;
  pricePerGbMonth = 0.0119;
  private seq = 0;

  async createSnapshot(vm: SnapshotVm, opts: { label: string; labels: Record<string, string> }): Promise<CreateSnapshotResult> {
    this.calls.push(`create ${vm.id}`);
    if (this.createFails) throw new Error(this.createFails);
    const id = `img-${++this.seq}`;
    const status = this.createReturnsReady ? ("ready" as const) : ("creating" as const);
    this.images.set(id, {
      providerImageId: id,
      status,
      sizeGb: this.createReturnsReady ? 40 : null,
      createdAt: new Date().toISOString(),
      labels: opts.labels,
      deleted: false,
      serverId: vm.providerServerId,
    });
    return { providerImageId: id, providerActionId: `act-${this.seq}`, status };
  }

  async listSnapshots(scope: { organizationId: string; vmId?: string; environment: string }): Promise<SnapshotState[]> {
    this.calls.push(`list ${scope.organizationId}/${scope.vmId ?? "*"}`);
    return [...this.images.values()].filter((img) => {
      if (img.deleted) return false;
      // Mirrors a label selector: `managed-by`, the org and the environment always, the box when asked.
      const vmId = scope.vmId ?? img.labels["cc-vm"];
      return labelsMatchScope(img.labels, { organizationId: scope.organizationId, vmId, environment: scope.environment });
    });
  }

  async getSnapshot(ref: SnapshotRef): Promise<SnapshotState | "missing"> {
    const img = this.images.get(ref.providerImageId);
    // Same distinction the Hetzner provider makes: gone is "missing", not-ours throws.
    if (!img || img.deleted) return "missing";
    if (!labelsMatchScope(img.labels, ref)) {
      throw new Error(`Snapshot ${ref.providerImageId} is not this environment's image for ${ref.vmId} — refusing to touch it`);
    }
    return img;
  }

  async deleteSnapshot(ref: SnapshotRef): Promise<void> {
    this.calls.push(`delete ${ref.providerImageId}`);
    const img = this.images.get(ref.providerImageId);
    if (!img || img.deleted) throw new Error(`Snapshot ${ref.providerImageId} no longer exists`);
    if (!labelsMatchScope(img.labels, ref)) {
      throw new Error(`Snapshot ${ref.providerImageId} is not this environment's image for ${ref.vmId} — refusing to touch it`);
    }
    img.deleted = true;
  }

  async restoreInPlace(vm: SnapshotVm, ref: SnapshotRef): Promise<{ providerActionId: string | null }> {
    this.calls.push(`restore ${vm.id} <- ${ref.providerImageId}`);
    const img = this.images.get(ref.providerImageId);
    if (!img || img.deleted) throw new Error(`Snapshot ${ref.providerImageId} no longer exists`);
    if (!labelsMatchScope(img.labels, ref)) {
      throw new Error(`Snapshot ${ref.providerImageId} is not this environment's image for ${ref.vmId} — refusing to touch it`);
    }
    if (img.status !== "ready") throw new Error(`Snapshot ${ref.providerImageId} is ${img.status}; only an available image can be restored`);
    return { providerActionId: `act-restore-${++this.seq}` };
  }

  async serverBusy(vm: SnapshotVm): Promise<{ busy: boolean; reason: string | null }> {
    this.calls.push(`busy? ${vm.id}`);
    return this.busy ? { busy: true, reason: this.busy } : { busy: false, reason: null };
  }

  async stopServer(vm: SnapshotVm): Promise<void> {
    this.calls.push(`stop ${vm.id}`);
    this.stopped.add(vm.providerServerId);
  }

  async startServer(vm: SnapshotVm): Promise<void> {
    this.calls.push(`start ${vm.id}`);
    this.stopped.delete(vm.providerServerId);
  }

  describeCost(snapshot: { sizeGb: number | null }): SnapshotCost {
    const sizeGb = snapshot.sizeGb ?? 0;
    return {
      sizeGb,
      monthlyCost: estimateMonthlyCost(sizeGb, this.pricePerGbMonth),
      currency: "EUR",
      pricePerGbMonth: this.pricePerGbMonth,
      note: `fake provider: EUR ${this.pricePerGbMonth}/GB/month`,
    };
  }

  // ---- test helpers ----

  /** Finish a copy the way a provider eventually does. */
  finish(providerImageId: string, sizeGb: number): void {
    const img = this.images.get(providerImageId);
    if (!img) throw new Error(`no such fake image ${providerImageId}`);
    img.status = "ready";
    img.sizeGb = sizeGb;
  }

  fail(providerImageId: string): void {
    const img = this.images.get(providerImageId);
    if (!img) throw new Error(`no such fake image ${providerImageId}`);
    img.status = "failed";
  }

  /** An image that belongs to somebody else — another org, box or environment. */
  plant(id: string, vm: SnapshotVm, environment: string): void {
    this.images.set(id, {
      providerImageId: id,
      status: "ready",
      sizeGb: 10,
      createdAt: new Date().toISOString(),
      labels: snapshotLabels(vm, environment),
      deleted: false,
      serverId: vm.providerServerId,
    });
  }
}
