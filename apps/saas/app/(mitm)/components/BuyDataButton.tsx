"use client";

import { useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { orpc } from "@/lib/orpc.client";
import { creditPriceUsd } from "../lib/exit-allowance";

const PACKS = [5, 25, 100];

/**
 * **Buy more data** for ControlClaw residential: a secondary button in the Exit card's action row,
 * next to Connect, that opens the packs. Picking one goes to Stripe checkout.
 */
export function BuyDataButton({ usdPerGigabyte }: { usdPerGigabyte: number }) {
  const [busy, setBusy] = useState<number | null>(null);

  const buy = async (gigabytes: number) => {
    setBusy(gigabytes);
    try {
      const { url } = await orpc.exitAllowance.buyCredit({ gigabytes });
      window.location.href = url;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t open checkout. Try again.");
      setBusy(null);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={busy !== null} data-testid="exit-allowance-buy">
          {busy !== null ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Buy more data
          <ChevronDown className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[240px]">
        <DropdownMenuLabel className="text-[12px] font-normal text-ink-2">
          ${usdPerGigabyte} per GB, paid up front. Credit never expires.
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {PACKS.map((gb) => (
          <DropdownMenuItem
            key={gb}
            className="cursor-pointer justify-between"
            onSelect={() => void buy(gb)}
            data-testid={`exit-allowance-buy-${gb}`}
          >
            <span>{gb} GB</span>
            <span className="text-ink-2">${creditPriceUsd(gb)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
