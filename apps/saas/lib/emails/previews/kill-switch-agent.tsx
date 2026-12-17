import * as React from "react";
import { KillSwitchTemplate, type KillSwitchTemplateProps } from "../kill-switch";

/** Preview only (`pnpm dev:email`). One agent stopped, not the whole organization. */
const KillSwitchAgent = (props: KillSwitchTemplateProps) => <KillSwitchTemplate {...props} />;

KillSwitchAgent.PreviewProps = { ...KillSwitchTemplate.PreviewProps, scope: "agent", agentName: "ops-test", stoppedCount: 1 } satisfies KillSwitchTemplateProps;

export default KillSwitchAgent;
