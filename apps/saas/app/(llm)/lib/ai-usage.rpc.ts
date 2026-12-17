import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { aiUsageInputSchema, buyTopupSchema } from "./ai-usage.schema";
import { keptMonthStart, MONTH_NOT_KEPT, readAiUsage } from "./ai-usage.server";
import { billing } from "@/lib/billing/server";
import { isSelfHosted } from "@/lib/runtime-env";

const get = authedProcedure.input(aiUsageInputSchema).handler(async ({ input, context }) => {
  if (input.month && !keptMonthStart(input.month, new Date())) throw new ORPCError("BAD_REQUEST", { message: MONTH_NOT_KEPT });
  return readAiUsage(context.session.organizationId, context.session.memberRole, { agentId: input.agentId, month: input.month });
});

/** Opens Stripe Checkout for one AI credit top-up; the webhook credits it once paid. */
const buyTopup = authedProcedure
  .input(buyTopupSchema)
  .handler(async ({ input, context }) => {
    // A top-up buys included AI, which a self-hosted console does not have (docs/features/self-hosted.md).
    if (isSelfHosted()) throw new ORPCError("BAD_REQUEST", { message: "This console has no included AI to top up. Agents use your own model keys." });
    return billing.startAiTopupCheckout(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input.amountUsd);
  });

export const aiUsageRouter = { get, buyTopup };
