import { PUBLIC, catalogTool } from "@/lib/tools/catalog-tool";
import { aiUsageInputSchema, buyTopupSchema } from "./ai-usage.schema";
import { usageSummary } from "./usage-calc";

/**
 * AI usage (docs/features/ai-usage.md) on WebMCP and the public MCP. Buying a top-up is a payment:
 * the tool opens Stripe Checkout and returns its page for a person to pay on, and charges nothing
 * by itself. The agents' MCP reads usage (`ai_usage` in `lib/mcp/agent-server.ts`) and cannot buy.
 */
export const tools = [
  catalogTool({
    name: "ai_usage_get",
    surfaces: PUBLIC,
    description:
      "AI usage for this month, or an earlier one with month (YYYY-MM): tokens (input, cached, output) and, for this month, the forecast to the month's end, in total, per agent with its models and keys, for the firewall's own AI checks, and per key or subscription; the included AI tokens with their forecast (when they run out, the shortfall and the top-up that covers it). Dollars for owners and admins: billed on pay-per-use keys and the estimate at API list prices.",
    input: aiUsageInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.aiUsage.get(input, options),
    select: (r) => usageSummary(r),
  }),
  catalogTool({
    name: "ai_topup_buy",
    surfaces: PUBLIC,
    description:
      "Top up AI credit: $10, $25 or $50, which buys that much AI usage at the providers' prices with no markup, used after the plan's included tokens and carried over to next month. Returns the Stripe checkout page for the person to pay on; nothing is charged until they do.",
    input: buyTopupSchema,
    permission: "manageBilling",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: `Opens a checkout for a $${input.amountUsd} AI credit top-up.`, cost: `$${input.amountUsd}, paid once on the checkout page.` }),
    call: (client, input, options) => client.aiUsage.buyTopup(input, options),
    select: (r) => r,
  }),
];
