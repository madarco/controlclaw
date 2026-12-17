import type { Kind } from "./types.js";

/**
 * A ControlClaw setting. The box holds no credential for the console: both the read and the change
 * go to the firewall's gate, which signs them for this agent (`settings-client.ts`).
 */
export const controlclawSetting: Kind<"controlclaw.setting"> = {
  diff: (step, ctx) => ctx.settings.read({ tool: step.spec.tool, values: step.spec.values }),
  apply: (step, ctx) => ctx.settings.apply({ runId: ctx.runId, template: ctx.template, stepId: step.id, tool: step.spec.tool, values: step.spec.values }),
};
