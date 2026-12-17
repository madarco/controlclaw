"use client";

import { AlertTriangle, Check, ChevronDown, Cpu, Gift, HardDrive, Info, MapPin, Server } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import type { PlacementCombo, PlacementOptions } from "../lib/agents.schema";
import { placementFitsTrial, trialPlacement } from "../lib/trial-placement";
import { CollapsibleSection } from "./CollapsibleSection";
import { billingFlags } from "@/lib/billing/flags";

/**
 * "Size and location" — the machine picker shared by the create-agent dialog and onboarding.
 *
 * Collapsed by default and pre-filled with the recommendation, so the one-click path is unchanged:
 * somebody who never opens it gets the size we recommend in the region their organisation is
 * already in. Everything inside it is a deliberate choice.
 *
 * Three things it has to get across, and they are the three things that surprise people:
 *
 * - **A size is a machine, and the machine differs by city.** The vCPU and disk numbers come from
 *   whatever Hetzner actually has in the chosen location, so they are read off the live answer
 *   rather than printed from a table.
 * - **Short stock is a warning, never a block.** Hetzner runs out of a type in a city for days at a
 *   time, but its availability flag is not trustworthy enough to act on: it called the whole cheap
 *   EU machine line empty while cheerfully building every one of them. So a combination it hints is
 *   short is *marked*, not disabled — and the create call tries the cheaper machine first anyway.
 *   The hard gates here are the network zone, which is a fact rather than a guess, and the cities a
 *   running coupon offer covers (`unavailableReason`, until the offer ends).
 * - **The region is settled by the first agent.** Later agents are confined to their firewall's
 *   network zone, and the picker says which box decided it and why it cannot be changed.
 *
 * Styling is the console's own (tokens + shadcn), with no onboarding CSS: onboarding renders this
 * inside `.ob-form`, where the surrounding styles are scoped to their own class names. The one
 * exception is the `onboarding` prop's free-trial card, which only onboarding renders and which
 * uses its classes (`.ob-trial-*` in `auth-shell.css`).
 */

export type PlacementValue = { size: string; location: string };

export function PlacementPicker({
  options,
  value,
  onChange,
  /** Open on first render — the demo page and a deep link use it; the product default is closed. */
  defaultOpen = false,
  idPrefix,
  onboarding,
}: {
  /** null while the options are still loading. The section renders, disabled, saying so. */
  options: PlacementOptions | null;
  value: PlacementValue;
  onChange: (next: PlacementValue) => void;
  defaultOpen?: boolean;
  idPrefix?: string;
  /**
   * Onboarding's wizard only; the console leaves it out. Drops the price note (the plan step shows
   * prices). With `trialOffered` (the organization would get the free trial at Checkout) and a Small
   * or Standard EU machine to offer (`trialPlacement`), the closed row becomes a "Free trial" card,
   * and it says so only while the pick still fits the trial.
   */
  onboarding?: { trialOffered: boolean };
}) {
  const [open, setOpen] = useState(defaultOpen);
  const autoId = useId();
  const prefix = idPrefix ?? autoId;
  const panelId = `${prefix}-placement-panel`;

  const comboAt = useMemo(() => {
    const map = new Map<string, PlacementCombo>();
    for (const c of options?.combos ?? []) map.set(`${c.size}/${c.location}`, c);
    return map;
  }, [options]);

  const chosen = comboAt.get(`${value.size}/${value.location}`) ?? null;
  const selectedSize = options?.sizes.find((s) => s.id === value.size) ?? null;
  const sizeLabel = selectedSize?.label ?? value.size;
  const locationInfo = options?.locations.find((l) => l.id === value.location) ?? null;

  // The one-line summary on the closed row. It is what most people will ever see of this, so it
  // carries the real machine, not the tier's name on its own.
  const summary = options
    ? [
        sizeLabel,
        chosen?.ramGb ? `${chosen.ramGb} GB` : null,
        locationInfo?.city ?? null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Loading…";

  // The free trial is offered only in onboarding, only when Checkout would give it, and only when a
  // Small or Standard EU machine is there to offer. `onTrial` is whether the current pick still gets it.
  const trial = onboarding?.trialOffered && options ? trialPlacement(options) : null;
  const onTrial = trial != null && placementFitsTrial(value);

  const body = !options ? (
    <p className="text-[12.5px] text-ink-2">Checking which machines are in stock…</p>
  ) : (
        <>
          <Field label="Machine size">
            <div className="grid gap-1.5" data-testid="placement-sizes">
              {options.sizes.map((s) => {
                const combo = comboAt.get(`${s.id}/${value.location}`);
                const short = !options.capacityUnknown && combo != null && combo.likelyShort;
                return (
                  <Row
                    key={s.id}
                    selected={value.size === s.id}
                    onClick={() => onChange({ ...value, size: s.id })}
                    testid={`placement-size-${s.id}`}
                    title={
                      // Each piece wraps as a whole at phone width, never inside a tag: Standard can
                      // carry two tags.
                      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span className="whitespace-nowrap">
                          {s.label} · {s.ramGb} GB
                        </span>
                        {s.recommended ? (
                          <span className="whitespace-nowrap rounded-full bg-brand-soft px-1.5 py-px text-[10.5px] font-medium text-brand-soft-fg">
                            Recommended
                          </span>
                        ) : null}
                        {trial && placementFitsTrial({ size: s.id, location: value.location }) ? (
                          <span
                            className="whitespace-nowrap rounded-full bg-allow-soft px-1.5 py-px text-[10.5px] font-medium text-allow-fg"
                            data-testid={`placement-trial-${s.id}`}
                          >
                            Free trial
                          </span>
                        ) : null}
                        {/* The price is part of the choice, so it sits on the row, not in a
                            footnote. "Included" is said out loud rather than left blank. */}
                        <span
                          className={cn("whitespace-nowrap text-[11.5px] font-medium", s.addOnUsd > 0 ? "text-ink" : "text-ink-2")}
                          data-testid={`placement-price-${s.id}`}
                        >
                          {s.priceLabel}
                        </span>
                      </span>
                    }
                    sub={
                      short
                        ? `${s.hint} Hetzner may be low on these machines in ${locationInfo?.city ?? value.location}. ControlClaw tries anyway and tells you if it fails.`
                        : s.hint
                    }
                    meta={combo && combo.vcpu > 0 ? <Specs combo={combo} /> : null}
                  />
                );
              })}
            </div>
          </Field>

          <Field label="Where it runs">
            <div className="grid gap-1.5" data-testid="placement-locations">
              {options.locations.map((l) => {
                const combo = comboAt.get(`${value.size}/${l.id}`);
                const short = l.allowed && !options.capacityUnknown && combo != null && combo.likelyShort;
                return (
                  <Row
                    key={l.id}
                    selected={value.location === l.id}
                    // The zone, and only the zone. Disabling a city for stock as well would let
                    // the two lists dead-end each other: a size only free in city X and a size
                    // only free in city Y would leave somebody sitting on (X) unable to reach
                    // either.
                    disabled={!l.allowed}
                    onClick={() => onChange({ ...value, location: l.id })}
                    testid={`placement-location-${l.id}`}
                    icon={<MapPin size={13} className="text-ink-2" />}
                    title={
                      <>
                        {l.city}, {l.country}{" "}
                        <span className="font-mono text-[11px] text-ink-2">{l.id}</span>
                      </>
                    }
                    sub={
                      !l.allowed
                        ? (l.unavailableReason ?? "Another region. Your agents all share one private network.")
                        : short
                          ? `Hetzner may be low on ${sizeLabel} machines here.`
                          : undefined
                    }
                  />
                );
              })}
            </div>
          </Field>

          {/* Onboarding leaves it out: the plan step that follows shows what everything costs. A build with
              no billing has no price to show (docs/plans/oss-fleet-seam.md). */}
          {selectedSize && !onboarding && billingFlags.enabled ? (
            <Note testid="placement-price-note">
              Servers are billed at our provider’s price × 1.3. A {selectedSize.label} server is{" "}
              <strong className="font-medium text-ink">${selectedSize.addOnUsd.toFixed(2)}/month</strong> in the EU, more in
              the US and Singapore. Your plan includes the first agent in the EU up to Standard (five on Team).
            </Note>
          ) : null}

          {options.pinned ? (
            <Note testid="placement-zone-note">
              Your agents and your firewall share one private network, so they all run in the same
              region.{" "}
              {options.pinned.byName ? (
                <>
                  <strong className="font-medium text-ink">{options.pinned.byName}</strong> is already there, so
                  this agent runs there too.
                </>
              ) : (
                <>This organization already has a region, so this agent runs there too.</>
              )}{" "}
              A different region would need its own firewall.
            </Note>
          ) : (
            <Note testid="placement-first-agent-note">
              You can create more agents later, but they’ll be in the same region you select.
            </Note>
          )}

          {options.capacityUnknown ? (
            <Note tone="warn" testid="placement-capacity-unknown">
              ControlClaw couldn’t check which machines are in stock, so this list has no machine details. If the
              size you pick is out of stock, ControlClaw tells you and builds nothing.
            </Note>
          ) : null}
        </>
  );

  if (trial) {
    return (
      <TrialCard
        open={open}
        onOpenChange={setOpen}
        onTrial={onTrial}
        summary={summary}
        // Keeps a trial size already picked (Standard in Ashburn becomes Standard in the EU).
        onUseTrial={() => onChange((options && trialPlacement(options, value.size)) ?? trial)}
        panelId={panelId}
      >
        {body}
      </TrialCard>
    );
  }

  return (
    <CollapsibleSection
      open={open}
      onOpenChange={setOpen}
      icon={<Server size={15} />}
      title="Size and location"
      summary={summary}
      panelId={panelId}
      panelClassName="grid gap-4"
      testid="placement-picker"
      toggleTestid="placement-toggle"
      summaryTestid="placement-summary"
    >
      {body}
    </CollapsibleSection>
  );
}

/**
 * Onboarding's closed row when the free trial is on offer. While the pick fits the trial it is the
 * "Free trial" card with its "14 days free" ribbon; once the pick leaves it (Large, a city
 * outside the EU) the ribbon goes, the card says the pick is not part of the trial, and one click
 * puts the trial back. Clicking the card, or "Change size or region", opens the usual lists.
 */
function TrialCard({
  open,
  onOpenChange,
  onTrial,
  summary,
  onUseTrial,
  panelId,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTrial: boolean;
  summary: string;
  onUseTrial: () => void;
  panelId: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("ob-trial", onTrial && "on")} data-testid="placement-picker">
      <button
        type="button"
        className="ob-trial-card"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid="placement-toggle"
      >
        {onTrial ? (
          <span className="ob-plan-ribbon trial" data-testid="placement-trial-ribbon">
            14 days free
          </span>
        ) : null}
        <span className="c-ico">{onTrial ? <Gift size={16} /> : <Server size={16} />}</span>
        <span className="c-text">
          <span className="c-name">{onTrial ? "Free trial" : "Size and location"}</span>
          <span className="c-summary" data-testid="placement-summary">
            {summary}
          </span>
          <span className="c-sub" data-testid="placement-trial-note">
            {onTrial
              ? "No charge for 14 days on the Solo plan. Card required."
              : "Not part of the free trial, which is a Small or Standard agent in the EU."}
          </span>
        </span>
        {onTrial ? (
          <span className="c-check" aria-hidden>
            <Check size={13} strokeWidth={3} />
          </span>
        ) : null}
      </button>
      <div className="ob-trial-actions">
        <button type="button" onClick={() => onOpenChange(!open)} aria-expanded={open} aria-controls={open ? panelId : undefined} data-testid="placement-change">
          {open ? "Hide sizes and regions" : "Change size or region"}
          <ChevronDown size={14} className={cn("transition-transform", open && "rotate-180")} />
        </button>
        {!onTrial ? (
          <button type="button" onClick={onUseTrial} data-testid="placement-use-trial">
            Use the free trial
          </button>
        ) : null}
      </div>
      {open ? (
        <div id={panelId} className="ob-trial-panel grid gap-4">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function Specs({ combo }: { combo: PlacementCombo }) {
  return (
    <span className="flex shrink-0 items-center gap-2.5 text-[11.5px] text-ink-2">
      <span className="flex items-center gap-1">
        <Cpu size={12} />
        {combo.vcpu} vCPU
      </span>
      <span className="flex items-center gap-1">
        <HardDrive size={12} />
        {combo.diskGb} GB
      </span>
    </span>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <span className="text-[12.5px] font-medium text-ink">{label}</span>
      {children}
    </div>
  );
}

/** One selectable row. Wraps under its specs at phone width rather than squeezing them. */
function Row({
  selected,
  disabled,
  onClick,
  title,
  sub,
  meta,
  icon,
  testid,
}: {
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
  title: React.ReactNode;
  sub?: string;
  meta?: React.ReactNode;
  icon?: React.ReactNode;
  testid?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      data-testid={testid}
      className={cn(
        "flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[10px] border px-3 py-2.5 text-left transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        disabled
          ? "cursor-not-allowed border-line bg-bg-2 opacity-60"
          : selected
            ? "border-brand bg-brand-soft"
            : "border-line hover:border-line-2",
      )}
    >
      {icon ? <span className="shrink-0">{icon}</span> : null}
      <span className="min-w-0 flex-1 basis-[12rem]">
        <span className="block text-[13px] font-medium text-ink">{title}</span>
        {sub ? <span className="mt-px block text-[12px] text-ink-2">{sub}</span> : null}
      </span>
      {meta}
      {selected && !disabled ? <Check size={14} className="shrink-0 text-brand" /> : null}
    </button>
  );
}

function Note({ children, tone = "info", testid }: { children: React.ReactNode; tone?: "info" | "warn"; testid?: string }) {
  const Icon = tone === "warn" ? AlertTriangle : Info;
  return (
    <div
      className={cn(
        "flex gap-2 rounded-[10px] border px-3 py-2.5 text-[12.5px]",
        tone === "warn" ? "border-block-border bg-block-soft text-block" : "border-line bg-bg-2 text-ink-2",
      )}
      data-testid={testid}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
