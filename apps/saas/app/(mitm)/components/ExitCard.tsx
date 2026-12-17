"use client";

import type { ComponentProps } from "react";
import { ExitCard as SharedExitCard } from "@controlclaw/console-ui/firewall/egress";
import type { ExitAllowanceView } from "../lib/exit-allowance.schema";
import { exitAllowanceSlot } from "./exit-allowance-slot";

/** The shared Exit card with ControlClaw's residential relay. */
export function ExitCard({ allowance, ...props }: Omit<ComponentProps<typeof SharedExitCard>, "allowance"> & { allowance?: ExitAllowanceView }) {
  return <SharedExitCard {...props} allowance={exitAllowanceSlot(allowance)} />;
}
