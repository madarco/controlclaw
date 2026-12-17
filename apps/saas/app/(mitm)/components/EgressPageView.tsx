"use client";

import type { ComponentProps } from "react";
import { EgressPageView as SharedEgressPageView } from "@controlclaw/console-ui/firewall/egress";
import { WebhooksCard } from "@/app/(webhooks)/components/WebhooksCard";
import type { ExitAllowanceView } from "../lib/exit-allowance.schema";
import { exitAllowanceSlot } from "./exit-allowance-slot";

/** The shared Internet access page with ControlClaw's residential relay and the incoming webhooks. */
export function EgressPageView({
  allowance,
  ...props
}: Omit<ComponentProps<typeof SharedEgressPageView>, "allowance" | "webhooks"> & { allowance: ExitAllowanceView }) {
  return <SharedEgressPageView {...props} allowance={exitAllowanceSlot(allowance)} webhooks={<WebhooksCard canManage={props.canManage} />} />;
}
