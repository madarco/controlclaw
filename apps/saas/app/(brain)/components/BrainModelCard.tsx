"use client";

import { BrainModelPicker } from "@controlclaw/console-ui/brain";
import type { BrainModelOption } from "../lib/brain.schema";

/**
 * The model for the brain's own calls: its nightly run and query expansion (T-217). Both run on the
 * organization's included AI key, so the choice is a cost, shown as what a night is expected to cost
 * for this brain's size. The picker is shared with the firewall panel (`@controlclaw/console-ui/brain`).
 *
 * `live={false}` (the demo) renders the given state and never calls the server.
 */

function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return "under 1¢";
  return n < 1 ? `about ${Math.round(n * 100)}¢` : `about $${n.toFixed(2)}`;
}

export function BrainModelCard({
  model,
  models,
  pageCount,
  canManage,
  running,
  live = true,
  onChanged,
}: {
  model: BrainModelOption["id"];
  models: BrainModelOption[];
  pageCount: number | null;
  canManage: boolean;
  /** The brain is running: the model is set on it. */
  running: boolean;
  live?: boolean;
  onChanged: () => void;
}) {
  return (
    <BrainModelPicker
      model={model}
      models={models.map((m) => ({
        id: m.id,
        label: m.label,
        blurb: m.id === "gpt-5.6-luna" ? "Inexpensive. Enough for most organizations." : "Better at reading long pages, about ten times the cost.",
        cost: `${usd(m.nightUsd)} a night`,
      }))}
      intro={`The model the brain uses for its own work: the nightly run that reads new pages, finds facts and tidies up, and the rewording of searches. It is paid from your plan’s included AI tokens.${
        pageCount !== null ? ` Costs are for a night on a brain of this size (${pageCount.toLocaleString("en-US")} pages).` : ""
      }`}
      canManage={canManage}
      running={running}
      live={live}
      onChanged={onChanged}
    />
  );
}
