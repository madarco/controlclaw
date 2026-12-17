import type { ExitAllowanceSlot } from "@controlclaw/console-ui/firewall/egress";
import type { ExitAllowanceView } from "../lib/exit-allowance.schema";
import { BuyDataButton } from "./BuyDataButton";
import { ExitAllowanceCard } from "./ExitAllowanceCard";

/** ControlClaw's residential relay in the shared Exit card: its included data and the Buy button. */
export function exitAllowanceSlot(allowance: ExitAllowanceView | undefined): ExitAllowanceSlot | undefined {
  if (!allowance) return undefined;
  return {
    available: allowance.available,
    buy: allowance.canBuy ? <BuyDataButton usdPerGigabyte={allowance.usdPerGigabyte} /> : null,
    card: <ExitAllowanceCard initial={allowance} />,
  };
}
