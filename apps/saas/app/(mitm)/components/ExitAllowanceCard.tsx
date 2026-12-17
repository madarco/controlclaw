"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Badge, Disclosure, Hint, Stack, UsageBar } from "@/app/(dashboard)/components/console-ui";
import { BYTES_PER_GB, formatBytes } from "../lib/exit-allowance";
import type { ExitAllowanceView } from "../lib/exit-allowance.schema";
import { resetDayLabel } from "@/app/(dashboard)/lib/format";

/**
 * The prepaid side of **ControlClaw residential (included)**: how much residential data the plan
 * still has this month and how much credit is left. Buying more is `BuyDataButton`, in the Exit
 * card's action row.
 *
 * It is the lower band of the Exit card, not a card of its own (`CardBody divided`), because
 * "where does my traffic leave from" and "how much of it have I got left" are one question to the
 * person asking. The explanation folds away behind one disclosure, the way the redesign folds away
 * everything that is read once; a state the customer has to act on — credit used up,
 * a credential that did not arrive — never does.
 */

const POLL_MS = 5_000;

export interface ExitAllowanceCardProps {
  initial: ExitAllowanceView;
  live?: boolean;
}

export function ExitAllowanceCard({ initial, live = true }: ExitAllowanceCardProps) {
  const [view, setView] = useState(initial);

  const refresh = useCallback(async () => {
    try {
      setView(await orpc.exitAllowance.get());
    } catch (e) {
      console.error("exitAllowance.get failed", e);
    }
  }, []);

  // The token is on its way to the firewall; the state settles on its next heartbeat.
  useEffect(() => {
    if (!live || view.tokenState !== "starting") return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [live, view.tokenState, refresh]);

  if (!view.available) return null;

  // Against everything there is to spend, not just the month's gigabyte: an organization with
  // 50 GB of credit bought is not "used up" because it went past the included one.
  const capacity = view.usedBytes + view.remainingBytes;
  const percent = capacity > 0 ? Math.min(100, Math.round((view.usedBytes / capacity) * 100)) : 100;
  const empty = view.remainingBytes <= 0;
  const resets = resetDayLabel(view.resetsAt);

  return (
    <Stack data-testid="exit-allowance-card">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-[15px] font-semibold tracking-[-0.01em] text-ink">
          Home-internet data{" "}
          <span className="text-[13px] font-normal text-ink-2">· {formatBytes(view.includedBytes)}/month included</span>
        </h3>
        {empty ? (
          <Badge tone="block" dot data-testid="exit-allowance-state">
            used up
          </Badge>
        ) : null}
      </div>

      <UsageBar
        percent={percent}
        warnAt={80}
        data-testid="exit-allowance-usage"
        left={
          <>
            <b>{formatBytes(view.usedBytes)}</b>
            {view.purchasedBytes > 0
              ? ` used this month · ${formatBytes(view.remainingBytes)} left, including ${formatBytes(view.purchasedBytes)} of credit`
              : ` used this month · ${formatBytes(view.remainingBytes)} left`}
          </>
        }
        right={`resets ${resets}`}
      />

      {empty ? (
        <div
          className="rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[13px] text-block-fg"
          data-testid="exit-allowance-empty"
        >
          Rules set to the ControlClaw residential exit stop working until you buy more data or the month
          resets on {resets}. They don’t fall back to your firewall’s own address, so nobody is
          quietly exposed.
        </div>
      ) : null}

      {view.tokenState === "starting" ? (
        <div className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="exit-allowance-starting">
          <Loader2 className="h-4 w-4 animate-spin" /> Sending the exit credential to your firewall…
        </div>
      ) : null}

      {view.tokenState === "failed" ? (
        <div
          className="flex items-start gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[13px] text-block-fg"
          data-testid="exit-allowance-error"
        >
          <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{view.lastError ?? "Couldn’t send the exit credential to your firewall."}</span>
        </div>
      ) : null}

      {/*
        A customer sending traffic through ControlClaw's network deserves a plain note about what
        that means and what it costs: what it is behind one disclosure, what we can see as one line
        that is always there. Buying is a button in the card's action row (BuyDataButton).
      */}
      <Disclosure flat title="How it works" data-testid="exit-allowance-about">
        <p className="m-0 max-w-[70ch] text-pretty text-[13px] text-ink-2">
          Some sites block traffic from data centres; this address looks like a home connection. Past
          the {formatBytes(view.includedBytes)} included, data is ${view.usdPerGigabyte} a GB, bought
          up front, and bought data never expires.
        </p>
      </Disclosure>
      <Hint data-testid="exit-allowance-privacy">
        ControlClaw sees which sites are visited and how much data is sent, never the content.
      </Hint>
    </Stack>
  );
}

/** Exported for the demo page and the tests: what one gigabyte is worth in bytes. */
export const EXIT_BYTES_PER_GB = BYTES_PER_GB;
