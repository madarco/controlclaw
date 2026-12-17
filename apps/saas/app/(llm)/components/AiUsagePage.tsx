import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { isTopupAmount } from "../lib/ai-usage";
import { readAiUsage } from "../lib/ai-usage.server";
import { AiUsageView } from "./AiUsageView";

/**
 * `/dashboard/ai-usage`, "Usage and cost" (docs/features/ai-usage.md). `?month=2026-10` shows an
 * earlier month. `?topup=25` comes from the usage email and picks that top-up; `?topup=ok` from Checkout.
 */
export default async function AiUsagePage({ searchParams }: { searchParams: Promise<{ topup?: string; month?: string | string[] }> }) {
  const session = await requirePagePermission("viewAgents");
  const { topup, month } = await searchParams;
  // A repeated `?month=` arrives as a list: only a single value is a month.
  const data = await readAiUsage(session.organizationId, session.memberRole, { month: typeof month === "string" ? month : undefined });
  const amount = Number(topup);
  return (
    <ConsolePage>
      <AiUsageView data={data} topup={{ suggested: isTopupAmount(amount) ? amount : null, done: topup === "ok" }} />
    </ConsolePage>
  );
}
