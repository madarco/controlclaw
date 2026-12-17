"use client";

import { useState } from "react";
import { AlertTriangle, Container, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { orpc } from "@/lib/orpc.client";

const MEMORY_GB = [2, 4, 8, 16, 32] as const;

/**
 * An agent in Docker on its page (docs/plans/docker-provider.md §3.4): its memory limit, changed
 * with no restart, and whether it runs privileged for Docker inside. In place of Change size.
 */
export function DockerBoxPanel({
  vmId,
  memoryGb,
  dockerInside,
  canManage,
  demo,
  egressPendingSince,
  egressPendingWhy,
}: {
  vmId: string;
  memoryGb: number;
  dockerInside: boolean;
  canManage: boolean;
  demo?: boolean;
  /** Its way out should be locked and its host does not answer: said here, never shown as healthy. */
  egressPendingSince?: string | null;
  egressPendingWhy?: "unreachable" | "stop_failed" | null;
}) {
  const [gb, setGb] = useState(memoryGb);
  const [saved, setSaved] = useState(memoryGb);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    if (demo) return;
    setBusy(true);
    setError("");
    try {
      await orpc.dockerBoxes.setMemory({ id: vmId, gb: gb as (typeof MEMORY_GB)[number] });
      setSaved(gb);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "The memory could not be changed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border px-4 py-3 text-[13px]" data-testid="docker-box-panel">
      <Container className="h-4 w-4 shrink-0 text-ink-2" />
      <span className="mr-auto min-w-0 text-ink-2">
        Runs in Docker{dockerInside ? ", privileged for Docker inside" : ""}. Its disk is the host&apos;s.
      </span>
      <label className="flex items-center gap-2">
        <span className="text-ink-2">Memory</span>
        <NativeSelect value={String(gb)} onChange={(e) => setGb(Number(e.target.value))} disabled={!canManage || busy} aria-label="Memory limit" data-testid="docker-memory">
          {/* The agent's own value too, when its size gave it one outside the list. */}
          {[...new Set([...MEMORY_GB, memoryGb])].sort((a, b) => a - b).map((g) => (
            <option key={g} value={g}>
              {g} GB
            </option>
          ))}
        </NativeSelect>
      </label>
      {canManage && gb !== saved ? (
        <Button size="sm" onClick={() => void save()} disabled={busy} data-testid="docker-memory-save">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Save
        </Button>
      ) : null}
      {egressPendingSince ? (
        <p role="alert" className="flex w-full items-start gap-2 text-destructive" data-testid="docker-egress-pending">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {egressPendingWhy === "stop_failed" ? (
            <span>
              Its way out is not locked to the firewall, and Docker on its host would not stop it (since {new Date(egressPendingSince).toLocaleString()}). It may
              reach the internet directly. Stop its container on the host, or delete the agent.
            </span>
          ) : (
            <span>
              Its way out is not locked to the firewall: its Docker host has not answered since {new Date(egressPendingSince).toLocaleString()}. It may reach the
              internet directly until the host answers again.
            </span>
          )}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="w-full text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
