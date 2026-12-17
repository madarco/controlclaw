import { Wrench } from "lucide-react";

/**
 * Across the top of every console page on a self-hosted console started with `SELF_HOSTED_DEV=true`.
 * That console honours the dev switches (unsecured agents, operator SSH keys, port 22, another
 * Ansible repo or branch), so whoever opens it has to know its boxes may not be locked down.
 */
export function SelfHostedDevBanner() {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-ask px-4 py-[7px] text-[13px] font-medium text-ask-fg md:px-[18px]"
      data-testid="self-hosted-dev-banner"
    >
      <Wrench className="h-[15px] w-[15px] shrink-0" />
      <span className="min-w-0">
        Development console
        <span className="font-normal opacity-80"> New agents may be built without the usual locks. Remove SELF_HOSTED_DEV for real use.</span>
      </span>
    </div>
  );
}
