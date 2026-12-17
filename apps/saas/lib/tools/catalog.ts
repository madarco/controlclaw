import { tools as confirm } from "./confirm.tools";
import { tools as agents } from "@/app/(agents)/lib/agents.tools";
import { tools as llm } from "@/app/(llm)/lib/llm.tools";
import { tools as channels } from "@/app/(channels)/lib/channels.tools";
import { tools as integrations } from "@/app/(integrations)/lib/integrations.tools";
import { tools as mcpServers } from "@/app/(integrations)/lib/mcp-servers.tools";
import { tools as google } from "@/app/(google)/lib/google.tools";
import { tools as drive } from "@/app/(drive)/lib/drive.tools";
import { tools as agentmail } from "@/app/(agentmail)/lib/agentmail.tools";
import { tools as mitm } from "@/app/(mitm)/lib/mitm.tools";
import { tools as security } from "@/app/(security)/lib/security.tools";
import { tools as kill } from "@/app/(kill)/lib/kill.tools";
import { tools as requests } from "@/app/(requests)/lib/requests.tools";
import { tools as backups } from "@/app/(backups)/lib/backups.tools";
import { tools as secrets } from "@/app/(user)/lib/secrets.tools";
import { tools as emailRules } from "@/app/(email)/lib/email-rules.tools";
import { tools as iam } from "@/app/(iam)/lib/iam.tools";
import { tools as agentTools } from "@/app/(mcp)/lib/agent-tools.tools";
import { tools as templates } from "@/app/(templates)/lib/templates.tools";
import { tools as skills } from "@/app/(skills)/lib/skills.tools";
import { billingTools as billing } from "@/lib/edition/billing.tools";
import { tools as contentRules } from "@/app/(security)/lib/content-rules.tools";
import { tools as appRules, agentTools as appRulesForAgents } from "@/app/(security)/lib/app-rules.tools";
import { tools as logins } from "@/app/(user)/lib/logins.tools";
import { tools as monitor } from "@/app/(activity)/lib/activity.tools";
import { tools as agentBox } from "@/app/(agents)/lib/agent-box.tools";
import { tools as updates } from "@/app/(vm)/lib/updates.tools";
import { tools as health } from "@/app/(health)/lib/health.tools";
import { tools as problems } from "@/app/(problems)/lib/problems.tools";
import { tools as bugReports } from "@/app/(support)/lib/support-reports.tools";
import { tools as doctor } from "@/app/(doctor)/lib/doctor.tools";
import { tools as network } from "@/app/(mitm)/lib/network.tools";
import { tools as aiUsage } from "@/app/(llm)/lib/ai-usage.tools";
import { tools as tailscale } from "@/app/(tailscale)/lib/tailscale.tools";
import { tools as remoteAccess } from "@/app/(tailscale)/lib/remote-access.tools";
import { tools as supportAccess } from "@/app/(ssh)/lib/ssh.tools";
import { tools as macDevices } from "@/app/(mac)/lib/mac.tools";
import { tools as inbound } from "@/app/(inbound)/lib/inbound.tools";
import { tools as webhooks } from "@/app/(webhooks)/lib/webhooks.tools";
import { tools as brain } from "@/app/(brain)/lib/brain.tools";
import { tools as teamChat } from "@/app/(mitm)/lib/team-chat.tools";
import { tools as adopt } from "@/app/(vm)/lib/adopt.tools";
import { byocEnabled } from "@/lib/byoc";
import { tools as dockerHosts } from "@/app/(vm)/lib/docker/docker-hosts.tools";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { tools as meetings } from "@/app/(meetings)/lib/meetings.tools";
import { tools as phone } from "@/app/(phone)/lib/phone.tools";
import { tools as orgTemplates } from "@/app/(templates)/lib/org-templates.tools";
import { tools as skillsDirectory } from "@/app/(skills)/lib/skills-directory.tools";
import { tools as account } from "@/app/(user)/lib/account.tools";
import type { CatalogTool } from "./types";

/**
 * Every console tool that needs no browser, shared by WebMCP and the hosted MCP server. Browser-only
 * tools (navigation, sign-in, onboarding, checkout) stay in their `*.webmcp.ts` files.
 */
export const catalog: readonly CatalogTool[] = [
  ...confirm,
  ...agents,
  // Adopting machines (docs/plans/byoc.md) only where this console does (`BYOC_ENABLED`): with it
  // off the tools are on no surface (WebMCP, the public MCP, the agents' MCP), the built-in skill
  // does not name them, and a call by name finds no tool.
  ...(byocEnabled() ? adopt : []),
  // Docker hosts only on a self-hosted console that creates agents in Docker (docs/plans/docker-provider.md).
  ...(dockerAgentsEnabled() ? dockerHosts : []),
  ...llm,
  ...channels,
  ...integrations,
  ...mcpServers,
  ...google,
  ...drive,
  ...agentmail,
  ...mitm,
  ...security,
  ...kill,
  ...requests,
  ...backups,
  ...secrets,
  ...emailRules,
  ...iam,
  ...agentTools,
  ...templates,
  ...skills,
  ...billing,
  ...contentRules,
  ...appRules,
  ...appRulesForAgents,
  ...logins,
  ...monitor,
  ...agentBox,
  ...updates,
  ...health,
  ...problems,
  ...bugReports,
  ...doctor,
  ...network,
  ...aiUsage,
  ...tailscale,
  ...remoteAccess,
  ...supportAccess,
  ...macDevices,
  ...inbound,
  ...webhooks,
  ...brain,
  ...teamChat,
  ...meetings,
  ...phone,
  ...orgTemplates,
  ...skillsDirectory,
  ...account,
];
