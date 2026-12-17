import type { ComponentProps } from "react";
import { PageHead as BasePageHead } from "@controlclaw/console-ui/kit/PageHead";
import { PageHelpButton } from "@/app/(tour)/components/PageHelp";

/**
 * The shared page head with the console's "?" page help first in the action row, on the pages
 * that have some (`app/(tour)/lib/page-help-steps.ts`).
 */
export function PageHead(props: Omit<ComponentProps<typeof BasePageHead>, "help">) {
  return <BasePageHead {...props} help={<PageHelpButton />} />;
}
