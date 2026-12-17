import { tools as navigation } from "./navigation.webmcp";
import { tools as confirm } from "./confirm.webmcp";
import { billingWebTools as billing } from "@/lib/edition/billing.webmcp";
import { hasPermission } from "@/lib/permissions";
import { catalog } from "@/lib/tools/catalog";
import { webTools } from "./tool-helpers";
import type { ToolContext } from "./types";
import { tools as agents } from "@/app/(agents)/lib/agents.webmcp";
import { tools as llm } from "@/app/(llm)/lib/llm.webmcp";
import { tools as channels } from "@/app/(channels)/lib/channels.webmcp";
import { tools as integrations } from "@/app/(integrations)/lib/integrations.webmcp";
import { tools as google } from "@/app/(google)/lib/google.webmcp";
import { tools as drive } from "@/app/(drive)/lib/drive.webmcp";
import { tools as agentmail } from "@/app/(agentmail)/lib/agentmail.webmcp";
import { tools as mitm } from "@/app/(mitm)/lib/mitm.webmcp";
import { tools as security } from "@/app/(security)/lib/security.webmcp";
import { tools as kill } from "@/app/(kill)/lib/kill.webmcp";
import { tools as requests } from "@/app/(requests)/lib/requests.webmcp";
import { tools as backups } from "@/app/(backups)/lib/backups.webmcp";
import { tools as secrets } from "@/app/(user)/lib/secrets.webmcp";
import { tools as emailRules } from "@/app/(email)/lib/email-rules.webmcp";
import { tools as iam } from "@/app/(iam)/lib/iam.webmcp";

export function consoleTools(ctx: ToolContext) {
  const listed = [
    ...navigation(ctx),
    ...confirm(ctx),
    ...billing(ctx),
    ...agents(ctx),
    ...llm(ctx),
    ...channels(ctx),
    ...integrations(ctx),
    ...google(ctx),
    ...drive(ctx),
    ...agentmail(ctx),
    ...mitm(ctx),
    ...security(ctx),
    ...kill(ctx),
    ...requests(ctx),
    ...backups(ctx),
    ...secrets(ctx),
    ...emailRules(ctx),
    ...iam(ctx),
  ];
  // Every other shared catalog tool (templates, skills, the agent tools switch, billing reads, and
  // whatever is added next) is in the browser as it is: a tool on the `webmcp` surface is never
  // left out because nobody wrote a module file for it.
  const names = new Set(listed.map((tool) => tool.name));
  const rest = webTools(ctx, catalog.filter((tool) => tool.surfaces.includes("webmcp") && !names.has(tool.name)));
  return [...listed, ...rest].filter((tool) => hasPermission(ctx.memberRole, tool.permission));
}
