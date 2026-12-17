import { autoUpdateRouter } from "@/app/(vm)/lib/auto-update.rpc";
import { phoneRouter } from "@/app/(phone)/lib/phone.rpc";
import { doctorRouter } from "@/app/(doctor)/lib/doctor.rpc";
import { healthRouter } from "@/app/(health)/lib/health.rpc";
import { problemsRouter } from "@/app/(problems)/lib/problems.rpc";
import { supportReportsRouter } from "@/app/(support)/lib/support-reports.rpc";
import { agentStatsRouter } from "@/app/(health)/lib/agent-stats.rpc";
import { meetingsRouter } from "@/app/(meetings)/lib/meetings.rpc";
import { agentmailRouter } from "@/app/(agentmail)/lib/agentmail.rpc";
import { profileRouter } from "@/app/(user)/lib/profile.rpc";
import { secretsRouter } from "@/app/(user)/lib/secrets.rpc";
import { loginsRouter } from "@/app/(user)/lib/logins.rpc";
import { emailRulesRouter } from "@/app/(email)/lib/email-rules.rpc";
import { contentRulesRouter } from "@/app/(security)/lib/content-rules.rpc";
import { appRulesRouter } from "@/app/(security)/lib/app-rules.rpc";
import { vmRouter } from "@/app/(vm)/rpc/vm.rpc";
import { vmSnapshotRouter } from "@/app/(vm)/rpc/vm-snapshot.rpc";
import { eventsRouter } from "@/app/(dashboard)/lib/events.rpc";
import { requestsRouter } from "@/app/(requests)/lib/requests.rpc";
import { autoApproveRouter, securityRouter } from "@/app/(security)/lib/security.rpc";
import { ruleMetricsRouter } from "@/app/(security)/lib/rule-metrics.rpc";
import { activityRouter } from "@/app/(activity)/lib/activity.rpc";
import { inboundRouter } from "@/app/(inbound)/lib/inbound.rpc";
import { searchRouter } from "@/app/(dashboard)/lib/search.rpc";
import { connectorsRouter } from "@/app/(integrations)/lib/connectors.rpc";
import { mcpServersRouter } from "@/app/(integrations)/lib/mcp-servers.rpc";
import { driveRouter } from "@/app/(drive)/lib/drive.rpc";
import { googleRouter } from "@/app/(google)/lib/google.rpc";
import { webhooksRouter } from "@/app/(webhooks)/lib/webhooks.rpc";
import { meteringRouter } from "@/app/(metering)/lib/metering.rpc";
import { firewallRouter } from "@/app/(mitm)/lib/firewall.rpc";
import { firewallStatsRouter } from "@/app/(mitm)/lib/firewall-stats.rpc";
import { teamChatRouter } from "@/app/(mitm)/lib/team-chat.rpc";
import { brainRouter } from "@/app/(brain)/lib/brain.rpc";
import { firewallUpdateRouter } from "@/app/(mitm)/lib/firewall-update.rpc";
import { adoptRouter } from "@/app/(vm)/lib/adopt.rpc";
import { dockerHostsRouter } from "@/app/(vm)/lib/docker/docker-hosts.rpc";
import { dockerBoxesRouter } from "@/app/(vm)/lib/docker/docker-boxes.rpc";
import { egressRouter } from "@/app/(mitm)/lib/egress.rpc";
import { exitRouter } from "@/app/(mitm)/lib/exit.rpc";
import { exitAllowanceRouter } from "@/app/(mitm)/lib/exit-allowance.rpc";
import { aiUsageRouter } from "@/app/(llm)/lib/ai-usage.rpc";
import { onboardingRouter } from "@/app/(auth)/lib/onboarding.rpc";
import { signupRequestRouter } from "@/app/(auth)/lib/signup-request.rpc";
import { agentsRouter } from "@/app/(agents)/lib/agents.rpc";
import { agentUpdateRouter } from "@/app/(agents)/lib/agent-update.rpc";
import { agentBatchRouter } from "@/app/(agents)/lib/agent-batch.rpc";
import { updateAllRouter } from "@/app/(vm)/lib/update-all.rpc";
import { resizeRouter } from "@/app/(agents)/lib/resize.rpc";
import { storageRouter } from "@/app/(agents)/lib/storage.rpc";
import { channelsRouter } from "@/app/(channels)/lib/channels.rpc";
import { llmRouter } from "@/app/(llm)/lib/llm.rpc";
import { skillsRouter } from "@/app/(skills)/lib/skills.rpc";
import { notesRouter } from "@/app/(notes)/lib/notes.rpc";
import { webSearchRouter } from "@/app/(web-search)/lib/web-search.rpc";
import { tailscaleRouter } from "@/app/(tailscale)/lib/tailscale.rpc";
import { remoteAccessRouter } from "@/app/(tailscale)/lib/remote-access.rpc";
import { macRouter } from "@/app/(mac)/lib/mac.rpc";
import { supportRouter } from "@/app/(support)/lib/support.rpc";
import { killSwitchRouter } from "@/app/(kill)/lib/kill-switch.rpc";
import { browsersRouter } from "@/app/(browsers)/lib/browsers.rpc";
import { mcpConnectionsRouter } from "@/app/(mcp)/lib/connections.rpc";
import { agentMcpRouter } from "@/app/(mcp)/lib/agent-mcp.rpc";
import { templatesRouter } from "@/app/(templates)/lib/apply-grant.rpc";
import { backupsRouter } from "@/app/(backups)/lib/backups.rpc";
import { membersRouter } from "@/app/(iam)/lib/members.rpc";
import { organizationsRouter } from "@/app/(iam)/lib/organizations.rpc";
import { twoFactorRouter } from "@/app/(iam)/lib/two-factor.rpc";
import { passwordRouter } from "@/app/(iam)/lib/password.rpc";
import { tourRouter } from "@/app/(tour)/lib/tour.rpc";
import { sshRouter } from "@/app/(ssh)/lib/ssh.rpc";
import { diskRouter } from "@/app/(vm)/rpc/disk.rpc";
import { billingRouters } from "@/lib/edition/billing.router";
import { adminRouters } from "@/lib/edition/admin.router";
import { siteRouters } from "@/lib/edition/site.router";

export const router = {
  onboarding: onboardingRouter,
  agents: agentsRouter,
  agentBatch: agentBatchRouter,
  agentUpdate: agentUpdateRouter,
  updateAll: updateAllRouter,
  agentResize: resizeRouter,
  agentStorage: storageRouter,
  profile: profileRouter,
  secrets: secretsRouter,
  logins: loginsRouter,
  emailRules: emailRulesRouter,
  contentRules: contentRulesRouter,
  appRules: appRulesRouter,
  vm: vmRouter,
  disk: diskRouter,
  vmSnapshots: vmSnapshotRouter,
  events: eventsRouter,
  requests: requestsRouter,
  security: securityRouter,
  autoApprove: autoApproveRouter,
  ruleMetrics: ruleMetricsRouter,
  activity: activityRouter,
  inbound: inboundRouter,
  search: searchRouter,
  integrations: connectorsRouter,
  mcpServers: mcpServersRouter,
  drive: driveRouter,
  google: googleRouter,
  agentmail: agentmailRouter,
  phone: phoneRouter,
  webhooks: webhooksRouter,
  metering: meteringRouter,
  egress: egressRouter,
  exit: exitRouter,
  exitAllowance: exitAllowanceRouter,
  aiUsage: aiUsageRouter,
  firewall: firewallRouter,
  firewallStats: firewallStatsRouter,
  teamChat: teamChatRouter,
  brain: brainRouter,
  autoUpdate: autoUpdateRouter,
  firewallUpdate: firewallUpdateRouter,
  adopt: adoptRouter,
  dockerHosts: dockerHostsRouter,
  dockerBoxes: dockerBoxesRouter,
  channels: channelsRouter,
  llm: llmRouter,
  skills: skillsRouter,
  notes: notesRouter,
  webSearch: webSearchRouter,
  tailscale: tailscaleRouter,
  remoteAccess: remoteAccessRouter,
  mac: macRouter,
  killSwitch: killSwitchRouter,
  browsers: browsersRouter,
  mcpConnections: mcpConnectionsRouter,
  agentMcp: agentMcpRouter,
  templates: templatesRouter,
  backups: backupsRouter,
  members: membersRouter,
  organizations: organizationsRouter,
  twoFactor: twoFactorRouter,
  password: passwordRouter,
  tour: tourRouter,
  support: supportRouter,
  ssh: sshRouter,
  doctor: doctorRouter,
  health: healthRouter,
  problems: problemsRouter,
  supportReports: supportReportsRouter,
  agentStats: agentStatsRouter,
  meetings: meetingsRouter,
  signupRequests: signupRequestRouter,
  // The cloud-only modules (`admin`, `billing`, `contact`), from their private folders. A build
  // without those folders has none of them (docs/plans/oss-fleet-seam.md).
  ...adminRouters,
  ...billingRouters,
  ...siteRouters,
};
