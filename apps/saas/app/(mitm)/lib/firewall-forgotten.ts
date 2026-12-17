import type { FirewallForgottenItem } from "@/lib/db/schema/mitm";

/** Client-safe half of `firewall-forgotten.server.ts` (T-109). */

/** Said on each row the teardown marked, where the console shows a provider's last error. */
export const FIREWALL_GONE_ERROR = "This was stored on the firewall that was deleted with your last agent. Add it again.";
/** Said on a model provider the running firewall turned out not to hold. */
export const FIREWALL_LOST_ERROR = "Your firewall no longer holds this key. Add it again.";

/** Where each kind is set up again. */
export const FORGOTTEN_HREF: Record<FirewallForgottenItem["kind"], string> = {
  llm: "/settings/ai-models",
  search: "/settings/ai-models",
  channel: "/dashboard/inbound",
  connector: "/dashboard/integrations",
  google: "/dashboard/integrations/google",
  drive: "/dashboard/integrations/drive-folders",
  exit: "/dashboard/internet",
  webhook: "/dashboard/integrations",
};

export type FirewallForgottenView = {
  /** Still to be set up again, in the order they were listed. */
  items: Array<FirewallForgottenItem & { href: string }>;
  /** When the firewall went (the latest teardown, when there were two). */
  since: string;
} | null;
