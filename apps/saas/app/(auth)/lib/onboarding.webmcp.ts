import { orpc } from "@/lib/orpc.client";
import { createOnboardingCheckout } from "./onboarding.actions";
import {
  onboardingCheckoutSchema,
  saveAgentConfigSchema,
  savePlanSelectionSchema,
} from "./onboarding.schema";
import {
  emptyInput,
  rpcTool,
  project,
  navigateExternal,
} from "@/lib/webmcp/tool-helpers";
import type { ToolContext } from "@/lib/webmcp/types";

export function tools(ctx: ToolContext) {
  return [
    rpcTool(ctx, {
      name: "onboarding_save_agent",
      description:
        "Save the first agent's configuration. Before checkout, complete the recovery-key step in the page or use backups_key_requirement and backups_set_first_key with the human's PUBLIC keys. Never request their private recovery key.",
      input: saveAgentConfigSchema,
      permission: "manageAgents",
      run: (input, options) => orpc.onboarding.saveAgentConfig(input, options),
    }),
    rpcTool(ctx, {
      name: "onboarding_choose_plan",
      description: "Save the plan choice. This does not complete checkout.",
      input: savePlanSelectionSchema,
      permission: "manageBilling",
      run: (input, options) =>
        orpc.onboarding.savePlanSelection(input, options),
    }),
    rpcTool(ctx, {
      name: "onboarding_checkout",
      description:
        "Start checkout for the saved plan and navigate to Stripe. The human completes payment. Where payments are disabled, this provisions the first agent. couponCode is a promotion code; it replaces the 14-day trial.",
      input: onboardingCheckoutSchema,
      permission: "manageBilling",
      run: async ({ couponCode }, { signal }) => {
        const response = await createOnboardingCheckout(couponCode);
        if (!response.url) throw new Error(response.error ?? "Could not start checkout");
        return navigateExternal(response.url, signal);
      },
      select: (response) => response,
    }),
    rpcTool(ctx, {
      name: "onboarding_progress",
      description:
        "Read the saved onboarding choices and provisioning progress.",
      input: emptyInput,
      permission: "viewConsole",
      readOnly: true,
      run: async (_, options) => ({
        state: await orpc.onboarding.getState(undefined, options),
        progress: await orpc.onboarding.getProvisioningProgress(
          undefined,
          options,
        ),
      }),
      select: (response) =>
        project(
          response,
          "state status agent name slug template channels size location plan interval quantity progress phase done",
        ),
    }),
  ];
}
