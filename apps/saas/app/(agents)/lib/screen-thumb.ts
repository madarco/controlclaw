/**
 * The picture of an agent's screen on its card and Home tab (docs/plans/screen-thumbnail.md). The
 * agent takes at most one every 30 s; the card asks on the same beat. The console keeps the newest one
 * in memory for 15 s, so several people looking at one agent share a read.
 */

/** How often the card asks (owner rule: 30 s, the agent's own limit, `THUMB_MIN_INTERVAL_MS` in the vm-agent). */
export const SCREEN_THUMB_REFRESH_MS = 30_000;
/** When an answer brings the same picture as the last one (the agent's 30 s had not quite run out), the card asks once more this much later. */
export const SCREEN_THUMB_RETRY_MS = 5_000;
/** How long the console keeps a picture: shorter than the card's beat, only so that people looking at one agent share a read. */
export const SCREEN_THUMB_CACHE_MS = 15_000;
/** A picture larger than this is not the agent's thumbnail; it is dropped. Matches `THUMB_MAX_BYTES` in the vm-agent. */
export const SCREEN_THUMB_MAX_BYTES = 256 * 1024;

export type ScreenThumbView =
  | { state: "ok"; src: string; capturedAt: string | null }
  /** Not running, an agent from before the thumbnail, no screen or no capture tools: the card draws its tile. */
  | { state: "none" }
  /** The read failed (slow, unreachable). Not kept: the card keeps the picture it has and asks again on its beat. */
  | { state: "error" };

/**
 * Newest picture per agent, in memory only, for `ttlMs`: expired pictures are dropped on every read,
 * whichever agent it is for. Bounded: past `max` agents the oldest entry goes. A read that is already on its way is shared rather than started again.
 */
export class ScreenThumbCache {
  private entries = new Map<string, { view: ScreenThumbView; at: number }>();
  private pending = new Map<string, Promise<ScreenThumbView>>();

  constructor(
    private readonly ttlMs = SCREEN_THUMB_CACHE_MS,
    private readonly max = 500,
    private readonly now: () => number = Date.now,
  ) {}

  async get(vmId: string, read: () => Promise<ScreenThumbView>): Promise<ScreenThumbView> {
    this.sweep();
    const hit = this.entries.get(vmId);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.view;
    const running = this.pending.get(vmId);
    if (running) return running;
    const p = read()
      .then((view) => {
        this.entries.delete(vmId);
        if (view.state === "error") return view;
        this.entries.set(vmId, { view, at: this.now() });
        while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
        return view;
      })
      .finally(() => this.pending.delete(vmId));
    this.pending.set(vmId, p);
    return p;
  }

  /** Forget an agent's picture now: it stopped, so its last screen is not kept even for the 15 s. */
  drop(vmId: string): void {
    this.entries.delete(vmId);
  }

  /** Drop every picture older than the cache's life. Entries are in the order they were stored, oldest first. */
  private sweep(): void {
    const t = this.now();
    for (const [vmId, entry] of this.entries) {
      if (t - entry.at < this.ttlMs) break;
      this.entries.delete(vmId);
    }
  }
}
