import { CONTAINER_NO_CODE_SHORT, isContainerSentVia } from "@controlclaw/console-ui/lib/container-code";
import { AUDIT_STATUS_LABEL, FINDING_SEVERITY_TO_VERDICT, auditVerdict, type ActivityRow } from "./activity.schema";
import { templateName } from "@/app/(templates)/lib/system-templates";
import { AI_CATEGORY_LABEL, UPDATE_TRAFFIC_RULE, type AiCategory } from "./activity-ingest.schema";
import { countryLabel } from "@/app/(mitm)/lib/countries";
import { RECOVERY_SENT_VIA } from "@/app/(mitm)/lib/recovery-confirm.schema";
import { boxSize } from "@/app/(vm)/lib/box-sizes";
import { grownMessage } from "@/app/(agents)/lib/storage";

type DeriveInput = {
  id: string;
  type: string;
  payload: unknown;
  createdAt: Date | string;
  vmName: string | null;
};

type Bag = Record<string, unknown>;

/** A template's name for a sentence: the name kept with the event for one of the organization's own, else the system template's. */
function tname(p: Record<string, unknown>): string | null {
  return str(p.templateLabel) ?? templateName(str(p.template));
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * How a change was confirmed: a code over a channel, or — when no channel could deliver one — the
 * organization's recovery key (T-99). The feed says which, because a change nobody's phone saw is
 * the one an owner most needs to be able to find later.
 */
function codeVia(p: Bag): string {
  const via = str(p.sentVia);
  if (via === RECOVERY_SENT_VIA) return "confirmed with the recovery key";
  if (isContainerSentVia(via)) return CONTAINER_NO_CODE_SHORT;
  return `code via ${via?.split(":")[0] ?? "channel"}`;
}

/** How a sign-in started, in the reader's words rather than the endpoint's. */
const SIGN_IN_METHOD_LABELS: Record<string, string> = {
  password: "Signed in with a password",
  username: "Signed in with a username",
  social: "Signed in with a linked account",
  magic_link: "Signed in with a magic link",
  email_verification: "Signed in by verifying their email",
  two_factor: "Signed in",
  passkey: "Signed in with a passkey",
};

const SECOND_FACTOR_LABELS: Record<string, string> = {
  totp: "a code from an authenticator app",
  backup_code: "a backup code",
  otp: "a one-time code",
  passkey: "a passkey, which counts as both steps",
};

function bool(v: unknown): boolean {
  return v === true;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * A `BoxSizeId` as the console names it everywhere else — "Large", not "large". The payload carries
 * the id because that is what the resize was asked for by; the catalogue turns it into the word.
 */
function sizeLabel(v: unknown): string | null {
  const id = str(v);
  return id ? (boxSize(id)?.label ?? id) : null;
}

/** One `event` row -> the shape the Activity page renders. A change an app made over MCP says so. */
export function deriveRow(input: DeriveInput): ActivityRow {
  const row = deriveEventRow(input);
  const p = (input.payload ?? {}) as Bag;
  if (p.via !== "mcp") return row;
  return { ...row, message: `${row.message} (through ${str(p.viaClient) ?? "an MCP app"})` };
}

function deriveEventRow(input: DeriveInput): ActivityRow {
  const p = (input.payload ?? {}) as Bag;
  const title = str(p.title);
  const name = str(p.name);
  const vmId = str(p.vmId);
  const agent = input.vmName ?? name ?? (vmId ? vmId.slice(0, 8) : null);
  const createdAt =
    input.createdAt instanceof Date ? input.createdAt.toISOString() : input.createdAt;

  const base = { id: input.id, createdAt, type: input.type, agent };
  // Who decided a permission request: a person, a rule, OpenClaw's own UI, the expiry sweep, or
  // the firewall's AI review under a rule's policy.
  const resolvedBy = str(p.resolvedBy);
  const decider = resolvedBy === "ai" ? "AI review" : (resolvedBy ?? (bool(p.auto) ? "rule" : "user"));

  switch (input.type) {
    case "permission.approved":
      return {
        ...base,
        verdict: "allow",
        source: decider,
        message: title ?? "permission approved",
      };
    case "permission.created":
      return {
        ...base,
        verdict: "ask",
        source: p.raisedBy === "ai" ? "AI review" : decider,
        message: title ?? "permission requested",
      };
    case "permission.denied":
      return {
        ...base,
        verdict: "block",
        source: decider,
        message: title ?? "permission denied",
      };
    case "permission.expired":
      return {
        ...base,
        verdict: null,
        source: "system",
        message: `${title ?? "permission request"} (expired unanswered)`,
      };
    // The firewall took back an email approval: that person was removed from the email rules.
    case "permission.revoked":
      return {
        ...base,
        verdict: "block",
        source: "firewall",
        message: `${title ?? "permission"} (approval revoked: removed from the email rules)`,
      };

    case "vm.create":
      return { ...base, verdict: null, source: "system", message: `Created ${name ?? "agent"}` };
    case "vm.start":
      return { ...base, verdict: null, source: "user", message: `Started ${name ?? "agent"}` };
    // Firewall page: a person queued a proxy-service command, then the box reported how it went.
    case "firewall.command":
      return { ...base, verdict: null, source: "user", message: `Requested firewall ${str(p.action) ?? "command"}` };
    case "firewall.result": {
      const action = str(p.action) ?? "command";
      const ok = bool(p.ok);
      const msg = str(p.message);
      return {
        ...base,
        verdict: ok ? "allow" : "error",
        source: "system",
        message: ok ? `Firewall ${action} done` : `Firewall ${action} failed${msg ? `: ${msg}` : ""}`,
      };
    }
    case "vm.restart":
      return { ...base, verdict: null, source: "user", message: `Restarted ${name ?? "agent"}` };
    case "skill.switched":
      return { ...base, verdict: null, source: "user", message: `Switched ${bool(p.enabled) ? "on" : "off"} the skill ${str(p.skill) ?? ""} on ${name ?? "agent"}` };
    case "vm.hard_reboot":
      return { ...base, verdict: null, source: "user", message: `Hard rebooted ${name ?? "agent"}` };
    // An owner or admin made an agent's own storage larger (docs/features/disk-encryption.md).
    case "storage.grown": {
      const from = num(p.fromGb);
      const to = num(p.toGb);
      return { ...base, verdict: null, source: "user", message: grownMessage(name ?? null, from, to) };
    }
    // Server-level actions on the firewall: Hard reboot, and the recovery Restart's reboot,
    // power on and rebuild.
    case "firewall.server": {
      const action = str(p.action);
      const verb =
        action === "hard_reboot" ? "Hard rebooted" : action === "reboot" ? "Rebooted" : action === "power_on" ? "Powered on" : action === "rebuild" ? "Rebuilt" : "Acted on";
      return { ...base, verdict: null, source: "user", message: `${verb} the firewall server` };
    }
    case "brain.hard_reboot":
      return { ...base, verdict: null, source: "user", message: "Hard rebooted the brain" };
    case "vm.resumed":
      return { ...base, verdict: null, source: "agent", message: `Resumed ${name ?? "agent"}` };
    case "vm.ready":
      return { ...base, verdict: null, source: "agent", message: `Ready ${name ?? ""}`.trim() };
    case "vm.stop":
      return { ...base, verdict: null, source: "user", message: `Stopped ${name ?? "agent"}` };
    case "vm.paused":
      return { ...base, verdict: null, source: "agent", message: `Paused ${name ?? "agent"}` };
    case "vm.delete":
      return { ...base, verdict: null, source: "user", message: `Deleted ${name ?? "agent"}` };
    // A server found off that nobody stopped from the console (docs/features/stop-reasons.md).
    case "vm.stopped_unexpectedly": {
      const what = p.role === "mitm" ? "The firewall’s server" : `${agent ?? "The agent"}’s server`;
      return { ...base, verdict: "error", source: "agent", message: `${what} ${p.how === "provider" ? "was powered off at Hetzner" : "shut down by itself"}` };
    }
    case "vm.openclaw_doctor":
      return { ...base, verdict: null, source: "user", message: `Ran OpenClaw doctor on ${agent ?? "the agent"}` };

    // The free trial ended early to buy something it does not include (docs/features/billing.md).
    case "billing.trial_ended":
      return { ...base, verdict: null, source: "user", message: p.reason === "brain" ? "Ended the free trial to add the brain" : "Ended the free trial" };
    // A card that already had a trial: the person was asked before any charge (docs/features/billing.md).
    case "billing.trial_reuse_paid":
      return { ...base, verdict: null, source: "user", message: "Paid for the plan: the card had already been used for a free trial" };
    case "billing.trial_reuse_canceled":
      return { ...base, verdict: null, source: "user", message: "Canceled the plan instead of paying: the card had already been used for a free trial" };
    case "billing.trial_reuse_refunded":
      return { ...base, verdict: null, source: "system", message: "Refunded a charge that wasn’t confirmed, and canceled the plan" };
    case "billing.trial_reuse_expired":
      return { ...base, verdict: null, source: "system", message: "Canceled the plan: payment was not confirmed within a day" };

    // The organization's brain (docs/plans/gbrain.md). One per org, so it is "the brain", not a name.
    case "brain.create":
      return { ...base, verdict: null, source: "user", message: `Created the brain (${sizeLabel(p.size) ?? "Small"})` };
    case "brain.command": {
      const action = str(p.action) ?? "command";
      return {
        ...base,
        verdict: bool(p.ok) ? null : "error",
        source: "user",
        message: `${action === "start" ? "Started" : action === "stop" ? "Stopped" : action === "restart" ? "Restarted" : action} the brain${bool(p.ok) ? "" : " (it reported a failure)"}`,
      };
    }
    case "brain.delete":
      return { ...base, verdict: null, source: "user", message: str(p.backupId) ? "Deleted the brain, after its final backup" : "Deleted the brain" };
    case "brain.delete.started":
      return { ...base, verdict: null, source: "user", message: "Deleting the brain: taking its final backup first" };
    case "brain.delete.failed":
      return { ...base, verdict: "error", source: "system", message: `The brain was not deleted: ${str(p.reason) ?? "its final backup didn’t finish"}. It is running again.` };
    case "brain.open":
      return { ...base, verdict: null, source: "user", message: p.page === "pages" ? "Opened the brain’s pages" : "Opened the brain’s admin page" };
    // Agents connected to it: the summary is the firewall's own line, and already names the agent.
    case "brain.connect.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "a brain connection"}` };
    case "brain.connected": {
      const how = bool(p.tofu) ? "first use, no code" : str(p.sentVia) ? codeVia(p) : "no code needed";
      return { ...base, verdict: "allow", source: bool(p.tofu) ? "system" : "user", message: `${str(p.summary) ?? "Connected an agent to the brain"} (${how})` };
    }
    case "brain.connect.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "A brain connection"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "brain.connect.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "a brain connection"}` };
    case "brain.client.removed":
      return { ...base, verdict: null, source: "user", message: `Removed the app ${str(p.name) ?? "an outside app"} from the brain` };
    case "brain.disconnected":
      return { ...base, verdict: null, source: "user", message: `Disconnected ${str(p.name) ?? name ?? "an agent"} from the brain` };

    // Changing an agent's machine size. Three lines rather than one because the interesting part is
    // the outcome: a resize that rolled back left the box exactly as it was, and somebody reading
    // this later needs to be able to tell that from one that did not.
    case "vm.resize.started":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `Resizing ${name ?? "agent"} from ${sizeLabel(p.from) ?? "its size"} to ${sizeLabel(p.to) ?? "a new size"}`,
      };
    case "vm.resize.done": {
      const seconds = num(p.downtimeSeconds);
      return {
        ...base,
        verdict: "allow",
        source: "system",
        message: `${name ?? "Agent"} is now ${sizeLabel(p.to) ?? "a new size"}${seconds ? ` (${seconds}s offline)` : ""}`,
      };
    }
    case "vm.resize.failed":
      return {
        ...base,
        verdict: "error",
        source: "system",
        message: `Could not resize ${name ?? "agent"}${str(p.error) ? `: ${str(p.error)}` : ""}${
          bool(p.rolledBack) ? ". It is back at its old size" : ""
        }`,
      };
    // Someone took keyboard and mouse on the agent's browser — a browser that may be signed in
    // to the company's accounts. Every role in the organization can, so it is worth a line.
    case "vm.browser.open":
      return { ...base, verdict: null, source: "user", message: `Opened the browser on ${name ?? "agent"}` };
    // Security → Devices: a browser the firewall will no longer sign in (browser-enrollment.md).
    case "access.browser.revoke":
      return { ...base, verdict: null, source: "user", message: `Removed a browser${str(p.label) ? ` (${str(p.label)}${str(p.email) ? `, ${str(p.email)}` : ""})` : ""}` };
    // An MCP client connected to or cut off from this organization (docs/plans/controlplane-mcp.md §2.5).
    case "mcp.connected":
      return { ...base, verdict: null, source: "user", message: `Connected ${str(p.client) ?? "an MCP client"} to ControlClaw` };
    case "agent_mcp.mode":
      return {
        ...base,
        verdict: null,
        source: "user",
        message:
          p.mode === "off"
            ? "Turned off agents editing ControlClaw settings"
            : p.mode === "read"
              ? "Let agents read their ControlClaw settings"
              : "Let agents read their ControlClaw settings and ask for changes",
      };
    case "agent_mcp.agent":
      return {
        ...base,
        verdict: null,
        source: "user",
        message:
          p.override === "off"
            ? "Turned off editing ControlClaw settings for this agent"
            : p.override === "read"
              ? "Set editing ControlClaw settings to read only for this agent"
              : "Let this agent follow the organization on editing ControlClaw settings",
      };
    // The template an agent was created with: applied by the agent itself, once (docs/features/agent-templates.md).
    case "template.applied":
      return { ...base, verdict: "allow", source: "system", message: p.bundle === true ? `${name ?? "The agent"} applied the bundle ${tname(p) ?? ""}`.trimEnd() : `${name ?? "The agent"} applied its template, ${tname(p) ?? "a template"}` };
    // A test of an agent after a template was applied (docs/features/agent-templates.md, "Testing an agent").
    case "template.check_asked":
      return { ...base, verdict: null, source: "user", message: `Asked for a test of ${name ?? "an agent"} after its template was applied${str(p.noCode) === "nobody" ? ". No confirmation code was asked: nobody is approved on a channel" : ""}` };
    case "template.checked": {
      const verdict = str(p.verdict);
      const words = verdict === "works" ? "works" : verdict === "works-with-notes" ? "works, with notes" : verdict === "needs-attention" ? "needs attention" : null;
      return { ...base, verdict: verdict === "needs-attention" ? "error" : words ? "allow" : null, source: "system", message: words ? `The test of ${name ?? "an agent"} found that it ${words}` : `The test of ${name ?? "an agent"} did not finish` };
    }
    case "template.apply_failed":
      return { ...base, verdict: "error", source: "system", message: p.bundle === true ? `${name ?? "The agent"} could not finish applying the bundle ${tname(p) ?? ""}`.trimEnd() : `${name ?? "The agent"} could not finish applying its template, ${tname(p) ?? "a template"}` };
    // Confirmed in the console. The agent has not applied it yet; "applied its template" follows when it has.
    case "template.apply_asked":
      return { ...base, verdict: null, source: "user", message: `Asked ${name ?? "an agent"} to apply the ${p.bundle === true ? "bundle" : "template"} ${tname(p) ?? "a template"}${str(p.before) && str(p.before) !== str(p.template) ? `. It has ${(str(p.beforeLabel) ?? templateName(str(p.before)))}` : ""}${str(p.noCode) === "nobody" ? ". No confirmation code was asked: nobody is approved on a channel" : str(p.noCode) === "old-agent" ? ". No confirmation code was asked: the agent’s software doesn’t ask for one yet" : ""}` };
    case "template.apply_cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled applying the template ${tname(p) ?? "a template"} to ${name ?? "an agent"}` };
    // Several agents created at once: the one Confirm. Each agent then has its own "created" row.
    case "agent_batch.confirmed":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `Started creating ${p.agents === 1 ? "1 agent" : `${Number(p.agents) || 0} agents`} from the template ${tname(p) ?? ""}`,
        ...(str(p.batchId) ? { link: { href: `/dashboard/agents/batches/${str(p.batchId)}`, label: "See the batch" } } : {}),
      };
    case "agent_batch.cancelled":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `Cancelled creating agents from the template ${tname(p) ?? ""}: ${p.skipped === 1 ? "1 was" : `${Number(p.skipped) || 0} were`} not started`,
        ...(str(p.batchId) ? { link: { href: `/dashboard/agents/batches/${str(p.batchId)}`, label: "See the batch" } } : {}),
      };
    // Agent templates: an owner confirmed an apply, and each ControlClaw setting it changed.
    case "template_apply.confirmed":
      return { ...base, verdict: null, source: "user", message: `Confirmed applying the template ${tname(p) ?? ""} to ${p.agents === 1 ? "1 agent" : `${Number(p.agents) || 0} agents`}` };
    case "template_apply.revoked":
      return { ...base, verdict: null, source: "user", message: `Cancelled applying the template ${tname(p) ?? ""}` };
    case "template_apply.setting":
      return { ...base, verdict: "allow", source: "user", message: `Changed a setting of ${str(p.agent) ?? name ?? "an agent"} (template ${tname(p) ?? ""}, step ${str(p.stepId) ?? ""})` };
    case "template.captured":
      return { ...base, verdict: null, source: "user", message: `Read ${name ?? "an agent"}’s setup into a draft template` };
    case "template.step_repaired": {
      const steps = Array.isArray(p.steps) ? p.steps.filter((s): s is string => typeof s === "string") : [];
      return { ...base, verdict: null, source: "user", message: `Doctor repaired ${steps.length === 1 ? `the step ${steps[0]}` : steps.length ? `${steps.length} steps` : "a step"} of the template ${tname(p) ?? ""} on ${name ?? "an agent"}${bool(p.holds) ? "" : ". A step still fails"}` };
    }
    case "template.repair_outdated":
      return { ...base, verdict: null, source: "system", message: `${name ?? "An agent"} no longer uses Doctor’s repair of the template ${tname(p) ?? ""}. An update changed the template’s files, so its own scripts run again` };
    case "template.proposal_received":
      return { ...base, verdict: null, source: "user", message: `Sent a proposed update to the template ${tname(p) ?? ""} from ${name ?? "an agent"}’s repair (step ${str(p.step) ?? ""})`, ...(str(p.proposalId) ? { link: { href: `/dashboard/templates/proposals/${str(p.proposalId)}`, label: "Read the change" } } : {}) };
    case "template.proposal_deleted":
      return { ...base, verdict: null, source: "user", message: `Deleted a proposed update to the template ${tname(p) ?? ""}` };
    case "org_template.saved":
      return { ...base, verdict: null, source: "user", message: `Saved the ${str(p.kind) === "bundle" ? "bundle" : "template"} ${str(p.templateLabel) ?? ""}` };
    case "org_template.renamed":
      return { ...base, verdict: null, source: "user", message: `Renamed a template to ${str(p.templateLabel) ?? ""}` };
    case "org_template.deleted":
      return { ...base, verdict: null, source: "user", message: `Deleted the template ${str(p.templateLabel) ?? ""}` };
    case "org_skill.saved":
      return { ...base, verdict: null, source: "user", message: `${str(p.importedFrom) ? "Imported" : "Saved"} the skill ${str(p.skillName) ?? ""}${Number(p.version) > 1 ? ` (version ${Number(p.version)})` : ""}${str(p.importedFrom) ? ` from ${str(p.importedFrom)}` : ""}` };
    case "org_skill.default_changed":
      return { ...base, verdict: null, source: "user", message: bool(p.on) ? `Marked the skill ${str(p.skillName) ?? ""} for new agents` : `Took the skill ${str(p.skillName) ?? ""} off the list for new agents` };
    case "skill.started": {
      const failed = Array.isArray(p.failed) ? p.failed.filter((n): n is string => typeof n === "string").slice(0, 5) : [];
      const installed = Number(p.installed) || 0;
      const notes = Number(p.notes) || 0;
      const agent = name ?? "A new agent";
      // The agent could take none, and that is not a failure of anything.
      const without = str(p.without) === "notes" ? "shared notes" : str(p.without) === "both" ? "skills and shared notes" : "skills";
      if (str(p.reason) === "unsupported") return { ...base, verdict: null, source: "system", message: `${agent} started without the organization's ${without}: its software cannot start with them yet` };
      if (str(p.reason) === "not-new") return { ...base, verdict: null, source: "system", message: `${agent} started without the organization's ${without}: it was not a new agent when they were sent` };
      const got = [installed || !notes ? (installed === 1 ? "1 skill" : `${installed} skills`) : null, notes ? (notes === 1 ? "1 set of shared notes" : `${notes} sets of shared notes`) : null].filter(Boolean).join(" and ");
      return { ...base, verdict: failed.length ? "error" : null, source: "system", message: `${agent} started with ${got} from the organization${failed.length ? `; not installed: ${failed.join(", ")}` : ""}` };
    }
    case "skill.installed":
      return { ...base, verdict: null, source: "user", message: `${bool(p.notes) ? "Put the shared notes" : "Installed the skill"} ${str(p.skill) ?? ""} on ${name ?? "agent"}${bool(p.noCode) ? ". No confirmation code was asked: nobody is approved on a channel" : ""}` };
    case "skill.captured":
      return { ...base, verdict: null, source: "user", message: `Asked ${name ?? "agent"} for its skill ${str(p.skill) ?? ""}, to save it in the organization’s skills. It is a draft until it is saved` };
    case "skill.restored":
      return { ...base, verdict: null, source: "user", message: `Put the skill ${str(p.skill) ?? ""} back on ${name ?? "agent"} as it was installed` };
    case "skill.removed":
      return { ...base, verdict: null, source: "user", message: `Removed the skill ${str(p.skill) ?? ""} from ${name ?? "agent"}${bool(p.changed) ? " (the agent had changed its copy)" : ""}` };
    case "notes.removed":
      return { ...base, verdict: null, source: "user", message: `Removed the shared notes ${str(p.notes) ?? ""} from ${name ?? "agent"}` };
    case "notes.restored":
      return { ...base, verdict: null, source: "user", message: `Put the shared notes ${str(p.notes) ?? ""} back on ${name ?? "agent"} as they were sent` };
    case "org_notes.saved":
      return { ...base, verdict: null, source: "user", message: `Saved the shared notes ${str(p.notesTitle) ?? str(p.notesName) ?? ""}${Number(p.version) > 1 ? ` (version ${Number(p.version)})` : ""}` };
    case "org_notes.deleted":
      return { ...base, verdict: null, source: "user", message: `Deleted the shared notes ${str(p.notesName) ?? ""}` };
    case "org_notes.retitled":
      return { ...base, verdict: null, source: "user", message: `Changed the title or the description of the shared notes ${str(p.notesTitle) ?? str(p.notesName) ?? ""}` };
    case "org_notes.default_changed": {
      // Rows written before the keys were the notes' own carry the skill's.
      const set = str(p.notesName) ?? str(p.skillName) ?? "";
      return { ...base, verdict: null, source: "user", message: bool(p.on) ? `Marked the shared notes ${set} for new agents` : `Took the shared notes ${set} off the list for new agents` };
    }
    case "notes.not_started": {
      const sets = Array.isArray(p.sets) ? p.sets.filter((n): n is string => typeof n === "string").slice(0, 5) : [];
      return { ...base, verdict: null, source: "system", message: `${name ?? "A new agent"} started without the organization's shared notes${sets.length ? ` (${sets.join(", ")})` : ""}: its software cannot take them yet` };
    }
    case "org_skill.deleted":
      return { ...base, verdict: null, source: "user", message: `Deleted the skill ${str(p.skillName) ?? ""}` };
    case "settings_change.applied":
      return { ...base, verdict: "allow", source: "user", message: `Applied an agent’s request: ${str(p.title) ?? "a settings change"}` };
    case "settings_change.failed":
      return { ...base, verdict: "error", source: "user", message: `Could not apply an agent’s request: ${str(p.title) ?? "a settings change"}${str(p.error) ? ` (${str(p.error)})` : ""}` };
    case "mcp.codes_in_console":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: p.enabled === true
          ? "Set confirmation codes for MCP apps to the console only"
          : "Let MCP apps pass on confirmation codes",
      };
    case "mcp.disconnected":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: p.byOwner === true
          ? `Disconnected someone’s ${str(p.client) ?? "MCP client"}`
          : `Disconnected ${str(p.client) ?? "an MCP client"}`,
      };
    case "access.browser.revoke_all":
      return { ...base, verdict: null, source: "user", message: "Signed out every browser from the organization’s agents" };

    case "secret.created":
      return { ...base, verdict: null, source: "user", message: `Stored secret ${name ?? ""}`.trim() };
    case "secret.deleted":
      return { ...base, verdict: null, source: "user", message: `Removed secret ${name ?? ""}`.trim() };
    case "secret.decrypt_failed":
      return { ...base, verdict: null, source: "system", message: `Could not decrypt secret ${name ?? ""}`.trim() };

    // Channels page: a change handed to the firewall, and how it ended.
    case "channel.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "channel change"}` };
    case "channel.applied":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "channel change"} (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    case "channel.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "channel change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "channel.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "channel change"}` };
    case "channel.orphaned":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "A channel"} lost the firewall that held its token` };

    // Updating an agent's box software: the same consent shape, worth its own wording because
    // "the box ran new code as root" is the part someone auditing this is looking for.
    case "agent.update.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "an agent update"}` };
    case "agent.update.started":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "An agent update"} started (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    case "agent.update.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "An agent update"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };

    // The firewall updating itself. Worth its own wording because it is the one update that takes
    // the whole org offline for the length of the run, not one box.
    case "firewall.update.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "a firewall update"}` };
    case "firewall.update.started":
      return {
        ...base,
        verdict: "allow",
        source: "user",
        message: `${str(p.summary) ?? "A firewall update"} started (${codeVia(p)}). Agents have no internet access until it finishes.`,
      };
    case "firewall.update.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "A firewall update"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };

    // Updating the whole organization on one code (T-100). Three lines for the batch, on top of the
    // per-box ones above, which the batch still writes. The batch line is the one that records what
    // a single code authorised — which is exactly the question an audit of this feature asks.
    case "org.update.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: update ${num(p.boxes) ?? "several"} boxes in one go` };
    case "org.update.started":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "An organization update"} started for ${num(p.boxes) ?? "several"} boxes (${bool(p.tofu) ? "first use, no code" : str(p.sentVia) === RECOVERY_SENT_VIA ? codeVia(p) : `one ${codeVia(p)}`})`,
      };
    case "org.update.finished": {
      const done = num(p.done) ?? 0;
      const failed = num(p.failed) ?? 0;
      const skipped = num(p.skipped) ?? 0;
      const tail = [failed ? `${failed} failed` : null, skipped ? `${skipped} skipped` : null].filter(Boolean).join(", ");
      return {
        ...base,
        // Not an error when some boxes failed: the per-box `*.update.failed` lines above say which,
        // and this line records that the batch ran. Only a batch that updated nothing is an error.
        verdict: done > 0 ? "allow" : "error",
        source: "system",
        message: `Organization update finished: ${done} updated${tail ? ` (${tail})` : ""}`,
      };
    }
    case "org.update.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "an organization update"}` };

    // Rescue shell access (docs/features/shell-access.md). Six lines of their own because this
    // is the one thing in the product that puts a person on the machine, and "who was on my box,
    // when, and who said they could be" is the question this feed exists to answer.
    case "ssh.proposed":
      return { ...base, verdict: "ask", source: "user", message: `Requested: ${str(p.summary) ?? "shell access"}${str(p.note) ? `: ${str(p.note)}` : ""}` };
    case "ssh.opened":
      return {
        ...base,
        verdict: "allow",
        source: "user",
        message: `${str(p.summary) ?? "Shell access"} opened (${codeVia(p)}, key ${str(p.fingerprint) ?? "unknown"}), ends ${str(p.endsAt)?.slice(0, 16).replace("T", " ") ?? "soon"} UTC`,
      };
    case "ssh.closed":
      // `reason` is set when the box ended it rather than a person — a reboot, in practice.
      return {
        ...base,
        verdict: null,
        source: str(p.reason) ? "system" : "user",
        message: `Shell access closed on ${agent ?? "a box"}${str(p.reason) ? `: ${str(p.reason)}` : ""}`,
      };
    case "ssh.expired":
      return { ...base, verdict: null, source: "system", message: `Shell access ended on its own on ${agent ?? "a box"}` };
    case "ssh.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "Shell access"} was not opened${str(p.error) ? `: ${str(p.error)}` : ""}` };
    // Reported by the box off sshd's own journal, so it appears whether or not a grant of ours
    // put that key there.
    case "ssh.login":
      return {
        ...base,
        verdict: null,
        source: "agent",
        message: `SSH login as ${str(p.user) ?? "someone"} on ${agent ?? "a box"}${str(p.fromIp) ? ` from ${str(p.fromIp)}` : ""} (key ${str(p.fingerprint) ?? "unknown"})`,
      };
    // An operator took the key for a grant this organization had already confirmed. Shown to the
    // customer deliberately: they said support could come in, and this is support coming in.
    case "ssh.accessed":
      return {
        ...base,
        verdict: "ask",
        source: "system",
        message: `ControlClaw support took the shell key for ${agent ?? "a box"}${str(p.at) ? ` at ${str(p.at)}` : ""}`,
      };

    case "llm.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "model provider change"}` };
    case "llm.applied":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) || bool(p.newAgent) ? "system" : "user",
        message: `${str(p.summary) ?? "model provider change"} (${bool(p.tofu) ? "first use, no code" : bool(p.newAgent) ? "applied with the agent’s creation, no code" : codeVia(p)})`,
      };
    case "llm.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "model provider change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "llm.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "model provider change"}` };
    // The console's model rows were corrected to what the agent's box reported it runs.
    case "llm.synced":
      return { ...base, verdict: null, source: "system", message: str(p.summary) ?? "Model updated to match the agent" };

    // Rules and logins kept on a firewall that is a container on this console's Docker: applied
    // with no code (lib/container-code.ts). Recorded only there; the cloud records none of these.
    case "firewall_rules.applied":
      return {
        ...base,
        verdict: "allow",
        source: "user",
        message: `${str(p.label) ?? "Firewall"}: ${str(p.summary) ?? "change applied"} (${codeVia(p)})`,
      };

    // Web search: the organization's paid search key, held by the firewall.
    case "websearch.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "web search change"}` };
    case "websearch.applied":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "web search change"} (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    case "websearch.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "web search change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "websearch.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "web search change"}` };

    // Integrations page: an app connection handed to the firewall, and how it ended.
    case "connector.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "app connection change"}` };
    case "connector.applied":
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "app connection change"} (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    case "connector.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "app connection change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "connector.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "app connection change"}` };

    // Tailscale: the owner putting a shell on their own agent, over their own network. Worth its
    // own wording because "somebody can now log in to this box" is the line an auditor looks for.
    case "tailscale.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "a Tailscale change"}` };
    case "tailscale.joined": {
      const node = (p.node ?? {}) as Record<string, unknown>;
      const where = str(node.name) ?? str(node.ip);
      return {
        ...base,
        verdict: "allow",
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "An agent joined your Tailscale network"}${where ? `, as ${where}` : ""} (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    }
    case "tailscale.left":
      return {
        ...base,
        verdict: null,
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "An agent left your Tailscale network"} (${bool(p.tofu) ? "first use, no code" : codeVia(p)})`,
      };
    case "tailscale.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "A Tailscale change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "tailscale.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "a Tailscale change"}` };
    // Remote access on a self-hosted console (docs/features/tailscale.md): the console itself on the
    // owner's tailnet, which opens it to every member there.
    case "tailnet.connected":
      return { ...base, verdict: "allow", source: "user", message: `Remote access with Tailscale turned on${str(p.nodeName) ? `: the console is ${str(p.nodeName)} on your tailnet` : ""}` };
    case "tailnet.disconnected":
      return { ...base, verdict: null, source: "user", message: "Remote access with Tailscale turned off" };

    // Paired devices (docs/features/mac-app.md): the OpenClaw Mac app being let in, or cut off.
    // Worth its own wording for the same reason Tailscale is — "something else can drive this agent
    // now" is a line an auditor looks for — and the summary already names the device.
    case "device.proposed":
      return { ...base, verdict: null, source: "user", message: `Requested: ${str(p.summary) ?? "a device change"}` };
    case "device.applied": {
      const how = bool(p.tofu) ? "first use, no code" : codeVia(p);
      return {
        ...base,
        // An approve widens access and a reject or remove narrows it, so only the first is an
        // `allow` — the other two are the owner taking something away and read as neutral.
        verdict: p.kind === "approve" ? "allow" : null,
        source: bool(p.tofu) ? "system" : "user",
        message: `${str(p.summary) ?? "A device change"} (${how})`,
      };
    }
    case "device.failed":
      return { ...base, verdict: "error", source: "system", message: `${str(p.summary) ?? "A device change"} failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "device.cancelled":
      return { ...base, verdict: null, source: "user", message: `Cancelled: ${str(p.summary) ?? "a device change"}` };

    case "inbound.channel.enabled":
      return { ...base, verdict: null, source: "system", message: `Enabled channel ${name ?? ""}`.trim() };
    case "inbound.channel.disabled":
      return { ...base, verdict: null, source: "system", message: `Disabled channel ${name ?? ""}`.trim() };

    case "egress.exit": {
      // The summary is the line the FIREWALL wrote into its confirmation message, so it says what
      // was actually confirmed rather than what the console asked for.
      const where = str(p.exitIp);
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `${str(p.summary) ?? "Changed the residential exit"}${where ? `, now leaving from ${where}` : ""}`,
      };
    }

    case "egress.rule_created":
      return { ...base, verdict: null, source: "user", message: `Added an internet access rule for ${str(p.matchDomain) ?? "a domain"} (${str(p.effect) ?? "allow"})` };

    case "egress.ai_settings_updated": {
      // `byDefault` is the control plane turning the review on for an org that never said
      // otherwise (`ensureAiReviewDefault`), so the line must not read as somebody's click.
      const byDefault = bool(p.byDefault);
      return {
        ...base,
        verdict: null,
        source: byDefault ? "system" : "user",
        message: byDefault
          ? `Turned on the firewall’s AI review by default (${str(p.model) ?? "model"})`
          : bool(p.enabled)
            ? `Turned on the firewall’s AI review (${str(p.model) ?? "model"})`
            : "Turned off the firewall’s AI review",
      };
    }

    // AI Log Review's False alarm (docs/features/ai-firewall-review.md#false-alarms).
    case "egress.ai_false_alarm_added":
    case "egress.ai_false_alarm_removed": {
      const what = `${AI_CATEGORY_LABEL[p.category as AiCategory] ?? "a finding"} on ${str(p.host) ?? "a host"}`;
      return {
        ...base,
        verdict: null,
        source: "user",
        message: input.type === "egress.ai_false_alarm_added" ? `Marked as a false alarm: ${what}` : `Removed the false alarm: ${what}`,
      };
    }

    // The organization's first recovery key, saved before it had a firewall (at sign-up, or when
    // creating its first agent). No code: there was nobody approved on a channel to send one to.
    case "backup.recovery_key.saved":
      return {
        ...base,
        verdict: "allow",
        source: "user",
        message: `Saved your recovery key${str(p.fingerprint) ? ` (${str(p.fingerprint)})` : ""}, first use, no code`,
      };

    // A box's disk passphrase sealed to the recovery key after the key was replaced. The firewall
    // did it and said so; nobody clicked.
    case "disk.resealed":
      return {
        ...base,
        verdict: "allow",
        source: "system",
        message: `${bool(p.firewall) ? "The firewall’s disk" : `${str(p.name) ?? "An agent"}’s disk`} is now sealed to your recovery key${str(p.fingerprint) ? ` (${str(p.fingerprint)})` : ""}`,
      };

    // A replacement the firewall took without a code: backups use the new key, no disk was moved.
    case "disk.reseal_skipped":
      return {
        ...base,
        verdict: "ask",
        source: "system",
        message: `Disks were not moved to your new recovery key${str(p.fingerprint) ? ` (${str(p.fingerprint)})` : ""}: it was saved without a confirmation code`,
      };

    case "iam.member.added":
      return { ...base, verdict: null, source: "system", message: "Member added" };

    /**
     * Sign-ins. The line says which factor was used, because the useful question a reader has is
     * not "did somebody sign in" but "did they have to prove more than one thing to do it".
     */
    case "iam.sign_in": {
      const second = str(p.secondFactor);
      const how = SIGN_IN_METHOD_LABELS[str(p.method) ?? ""] ?? "Signed in";
      if (second) {
        return { ...base, verdict: "allow", source: "user", message: `${how}, with ${SECOND_FACTOR_LABELS[second] ?? second}` };
      }
      // An account that HAS two-factor on, signing in without one, is the shape of a path that
      // slipped past the challenge — worth reading differently from an account that has none.
      return {
        ...base,
        verdict: bool(p.twoFactorEnabled) ? "ask" : null,
        source: "user",
        message: bool(p.twoFactorEnabled) ? `${how}, with no second factor` : `${how}, single factor`,
      };
    }

    case "iam.two_factor.enabled":
      return { ...base, verdict: "allow", source: "user", message: "Turned on two-step sign-in" };

    // The first proof of an address nobody had confirmed removed the account's other ways in
    // (lib/auth.unconfirmed-account.ts).
    case "iam.sign_ins_removed":
      return { ...base, verdict: "ask", source: "user", message: "Confirmed their email address, which removed the account's other ways in" };

    case "iam.password.changed":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: p.change === "set" ? "Set a password" : p.change === "reset" ? "Reset their password from the email" : "Changed their password",
      };

    case "iam.two_factor.disabled":
      return { ...base, verdict: "ask", source: "user", message: "Turned off two-step sign-in" };

    case "iam.two_factor.backup_codes_regenerated":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `Replaced their backup codes${typeof p.count === "number" ? ` (${p.count} new)` : ""}`,
      };

    case "iam.two_factor.required":
      return {
        ...base,
        verdict: "allow",
        source: "user",
        message: "Required two-step sign-in for everyone in the organization",
      };

    case "iam.two_factor.not_required":
      return {
        ...base,
        verdict: "ask",
        source: "user",
        message: "Stopped requiring two-step sign-in across the organization",
      };

    // Settings → Organization. The old name is in the payload too; the line only needs the new one.
    case "iam.organization.renamed":
      return {
        ...base,
        verdict: null,
        source: "user",
        message: `Renamed the organization to ${str(p.to) ?? "a new name"}`,
      };

    default:
      return { ...base, verdict: null, source: "system", message: input.type };
  }
}

/** The host on the firewall's own records about website logins (`rust/bins/mitm-agent/src/integrations/logins/mod.rs`). */
const LOGINS_HOST = "controlclaw-logins";
/** The source slot on every Network row about a website login. */
export const LOGINS_SOURCE = "Website logins";
/** Why a stand-in was stopped on the login's own site: the short words for the row, and what to do about it for the hover text. */
const LOGIN_WHY: Record<string, [string, string]> = {
  page: [
    "not on its sign-in page",
    "the password is only put into the sign-in request of the login’s sign-in page. If this request is the site’s sign-in, add its address to the login. It is on the firewall page (Secrets, Website logins, Extra sign-in addresses)",
  ],
  pending: [
    "sign-in address not allowed yet",
    "your firewall found this address on the login’s sign-in page and doesn’t use it until you allow it. Open the login on the firewall page (Secrets, Website logins). Tick the address under “Read off the sign-in page” and save. Then have the agent sign in again",
  ],
  expired: [
    "sign-in address no longer used",
    "you allowed this address, but it hasn’t been on the login’s sign-in page for 30 days. Your firewall stopped sending the password there. It is used again once the agent opens the sign-in page and the address is still on it. If the site changed its sign-in, open the login on the firewall page (Secrets, Website logins)",
  ],
  body: [
    "didn’t look like this site’s sign-in",
    "the sign-in request didn’t look like this site’s sign-in, so your firewall didn’t put the password in. It is only put in when the stand-in fills one field of a plain form or one top-level JSON field. A longer text, two fields, a file upload or any other kind of body is refused. If the agent typed only the stand-in into the password field, your firewall doesn’t know this site’s sign-in format. Save the login again as “Typed into the page” (Secrets, Website logins), or sign the agent in yourself",
  ],
  field: ["not on its sign-in page", "the stand-in wasn’t in the password field. That is the sign-in form’s own field if your firewall read the form, otherwise a field named like a password"],
  error: ["not on its sign-in page", "your firewall couldn’t check this request and refused it"],
  method: [
    "not on its sign-in page",
    "the request asked the site to treat it as another kind of request, with a _method field or X-HTTP-Method-Override header. A sign-in never does that",
  ],
  no_page: ["it has no sign-in page", "add one on the firewall page (Secrets, Website logins). Without it your firewall can’t tell which request is the sign-in, and puts the password nowhere"],
  place: [
    "not on its sign-in page",
    "the stand-in was in the address, in a header, or in a request that doesn’t send a form. The password is only put into the sign-in form",
  ],
  http: ["not https", "a password is never put into a plain http request. Use the site’s https address"],
  header: [
    "not on its sign-in page",
    "this login is saved as HTTP Basic, so the password is only put into the HTTP Basic header. The stand-in was somewhere else in the request",
  ],
  basic: [
    "not on its sign-in page",
    "the stand-in was in an HTTP Basic header, and this login isn’t saved as HTTP Basic. If the site signs in that way, save the login again as HTTP Basic. Do it on the firewall page (Secrets, Website logins)",
  ],
};
/** The rule on a request the proxy stopped for carrying a login's placeholder to another site. */
const LOGIN_TRIPWIRE_RULE = "login_tripwire";

type NetworkInput = {
  id: string;
  status: string;
  summary: string;
  detail: Record<string, unknown>;
  occurredAt: Date | string;
  vmName: string | null;
  /** The org's own agent this row is about (null when it is not one, or is gone). */
  vmId?: string | null;
  /** `ai:<finding_id>` on a finding. */
  dedupeKey?: string | null;
  /** The `agent_activity` source. The Network view carries two of them now: egress and webhook. */
  source?: string;
  /** Finding rows: the review's status (`ai_finding_review.status`), null before reviews. */
  review?: string | null;
  /** Finding rows: how many later findings repeat this one, and when the last came in. */
  repeats?: number | null;
  repeatLast?: Date | string | null;
};

/** The investigation's word on a finding, as the Findings list and the finding page show it. */
export const FINDING_CHECK: Record<string, { label: string; tone: "bad" | "ok" | "muted" }> = {
  pending: { label: "Investigating", tone: "muted" },
  running: { label: "Investigating", tone: "muted" },
  confirmed: { label: "Confirmed", tone: "bad" },
  uncertain: { label: "Not ruled out", tone: "bad" },
  dismissed: { label: "Dismissed by the investigation", tone: "ok" },
  failed: { label: "Investigation failed", tone: "muted" },
};

/** The finding page's path. */
export function findingHref(id: string): string {
  return `/dashboard/activity/findings/${encodeURIComponent(id)}`;
}

/** The query that opens the Ask Doctor dialog on a finding's page. */
export const ASK_DOCTOR_PARAM = "ask";
/** A finding's page with its Ask Doctor dialog open (the old Doctor-tab links land here). */
export function askDoctorHref(id: string): string {
  return `${findingHref(id)}?${ASK_DOCTOR_PARAM}=doctor`;
}

const STATUS_TO_VERDICT: Record<string, ActivityRow["verdict"]> = {
  allowed: "allow",
  asked: "ask",
  blocked: "block",
};

/** One `agent_activity` egress row -> the shape the Activity page renders. */
export function deriveNetworkRow(input: NetworkInput): ActivityRow {
  const d = input.detail ?? {};
  // An inbound webhook delivery shares this view with egress, because both are traffic the
  // firewall decided about, but nothing else about the two shapes is the same: there is no rule,
  // no host and no egress effect. Handled first so none of the egress wording below applies to it.
  if (input.source === "webhook") return deriveWebhookRow(input);
  if (input.source === "content_rule") return deriveContentRuleRow(input);
  if (input.source === "email_held") return deriveEmailHeldRow(input);
  const rule = str(d.rule);
  const statusCode = typeof d.statusCode === "number" ? d.statusCode : null;
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  let message = input.summary;
  // A gateway billing refusal reads as a plain 402 without this: say which allowance ran out, and
  // whose. `no_credit` is ours, and the wording has to make clear the organisation did nothing.
  // Kept short because the host and path come first and a long line is cut; the source slot below
  // carries the same fact where nothing can truncate it. It goes first because "402" with an
  // upstream error next to it is exactly the uninformative line this replaces.
  const included = str(d.included);
  // A residential flow is fail-closed: an error on one means the request never left, so the line
  // has to carry both facts. Saying only the reason lost which exit it was, and saying only
  // "residential exit" lost the reason, and the row is red now, so it has to explain itself.
  // The label is dropped when the reason already opens with it, because the proxy words its own
  // failures "residential exit unreachable: ..." and the two together read as a stutter.
  const error = str(d.error);
  const country = str(d.exitCountry);
  const label = d.exit === "residential" ? `residential exit${country ? `, ${countryLabel(country)}` : ""}` : null;
  // Matched against the bare words, not `label`, because `label` may carry the country too.
  const prefix = label && !error?.toLowerCase().startsWith("residential exit") ? `${label}: ` : "";
  if (included === "no_credit") message = `${message} (paused: ControlClaw’s AI provider is out of credit)`;
  else if (included === "used_up") message = `${message} (your included AI tokens are used up)`;
  else if (error) message = `${message} (${prefix}${error})`;
  else if (label) message = `${message} (${label})`;
  else if (d.tunnel === true) message = `${message} (tunnel)`;
  // Allowed because the agent was running a confirmed update (docs/features/agent-updates.md), not
  // by any rule of the organization's. Said on the line and in the source slot, so nobody reads it
  // as a hole in their deny-by-default policy.
  const customSwaps = Array.isArray(d.swapped) ? d.swapped.filter((name): name is string => typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(name)) : [];
  if (customSwaps.length) message = `${message} · swapped ${customSwaps.join(", ")}`;
  // Website logins (docs/plans/website-credentials.md). The firewall's own records of a login (added,
  // handed to an agent, deleted) say it all in the rule; the request the password went into says
  // which login and that the firewall put it in; a stand-in sent somewhere else says it was stopped.
  const login = str(d.login);
  const loginRecord = login !== null && str(d.host) === LOGINS_HOST;
  // The label goes first on all three: the request line after it can be long (a Google sign-in is
  // `POST accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute`) and a row is cut at
  // its end, which is where "signed in with login" used to sit, unread.
  const tripwire = login !== null && rule === LOGIN_TRIPWIRE_RULE;
  // The tripwire's prefix is short so the destination, the thing to read on that row, is not cut
  // off; the whole sentence is the row's hover text.
  let title: string | undefined;
  if (loginRecord) message = rule ?? `login ${login}`;
  else if (tripwire) {
    // On the login's own site, but not where a sign-in sends the password (login-swap-scope.md).
    // The hover text says what the owner can do, since a sign-in the firewall does not know yet
    // lands here too.
    const why = str(d.loginWhy);
    if (why) {
      const [short, long] = LOGIN_WHY[why] ?? LOGIN_WHY.page;
      title = `login ${login}: blocked, ${short}: ${long} · ${message}`;
      message = `login ${login}: blocked, ${short} · ${message}`;
    } else {
      title = `login ${login}: blocked, its stand-in was sent to a site that is not the login’s · ${message}`;
      message = `login ${login}: blocked on another site · ${message}`;
    }
  } else if (login) message = `login ${login}: password put in by the firewall · ${message}`;
  const updateTraffic = rule === UPDATE_TRAFFIC_RULE;
  if (updateTraffic && !error) message = `${message} (update traffic)`;
  // Inline AI review overruled the rule: say so, and why.
  const ai = d.ai as { verdict?: string; category?: string | null; by?: string } | undefined;
  const aiDecided = ai?.verdict === "block" || ai?.verdict === "ask";
  const aiApproved = ai?.by === "ai";
  if (aiDecided && ai?.category) message = `${message} · ${AI_CATEGORY_LABEL[ai.category as AiCategory] ?? ai.category}`;
  if (aiApproved) message = `${message} · approved by the AI under the rule's policy`;
  const decidedBy = included
    ? "Included AI"
    : updateTraffic
      ? "Agent update"
      : aiDecided || aiApproved
        ? `AI review (${rule ?? "proxy"})`
        : (rule ?? "proxy");
  if (login !== null && !loginRecord && !tripwire) title = message;
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: STATUS_TO_VERDICT[input.status] ?? null,
    // The source slot shows what decided the request: the AI review, the rule name, or the
    // proxy's default. A gateway billing refusal names itself here too, because it is the one
    // thing on these rows a reader has to see and the message can be cut off.
    // Every row about a login starts with the one name, so they read as a group and one search
    // (`LOGINS_SOURCE` in activity.rpc.ts) finds them all. What decided the request stays next to
    // it: the rule that allowed the sign-in, or the tripwire.
    source: loginRecord ? LOGINS_SOURCE : tripwire ? `${LOGINS_SOURCE} (tripwire)` : login !== null ? `${LOGINS_SOURCE} (${decidedBy})` : decidedBy,
    message,
    ...(title ? { title } : {}),
    agent: input.vmName,
    type: "egress",
    statusCode,
    rule,
  };
}

/**
 * One inbound webhook delivery (`docs/plans/webhooks.md`).
 *
 * The summary the firewall shipped is already the sentence a person reads ("Gmail push, refused,
 * the token was for a different audience"), so this adds only what the row's other slots need. The
 * source slot names the hook rather than a rule, because no rule decided this: the registration's
 * own checks did. There is deliberately no sender address anywhere; see §3.3.
 */
export function deriveWebhookRow(input: NetworkInput): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const forwarded = typeof d.forwardStatus === "number" ? d.forwardStatus : null;
  const name = str(d.hookName);
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: STATUS_TO_VERDICT[input.status] ?? null,
    source: name ? `Webhook (${name})` : "Webhook",
    message: input.summary,
    agent: input.vmName,
    type: "egress",
    // What the listener on the agent answered, when it got that far. A delivery refused by the
    // firewall never reached one, and shows no code rather than a misleading zero.
    statusCode: forwarded,
    rule: null,
  };
}

/** One `agent_activity` content_rule row: a content rule acted on a message. The text stays on the firewall. */
export function deriveContentRuleRow(input: NetworkInput): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: STATUS_TO_VERDICT[input.status] ?? null,
    source: d.purpose === "phone" ? "Content rules (call)" : d.purpose === "meeting" ? "Content rules (meeting)" : "Content rules",
    message: input.summary,
    agent: input.vmName,
    type: "egress",
    statusCode: null,
    rule: str(d.rule),
  };
}

/** One `agent_activity` email_held row: incoming mail the email rules held back. No sender, no subject. */
export function deriveEmailHeldRow(input: NetworkInput): ActivityRow {
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: "block",
    source: "Email rules",
    message: input.summary,
    agent: input.vmName,
    type: "egress",
    statusCode: null,
    rule: null,
  };
}

/** One `agent_activity` ai_review row (a finding of the firewall's AI review). */
export function deriveFindingRow(input: NetworkInput): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const explanation = str(d.explanation);
  const hosts = Array.isArray(d.hosts) ? d.hosts.filter((h): h is string => typeof h === "string") : [];
  const category = str(d.category);
  // Only a finding that names one host can be marked: the others were not looked at one by one.
  const falseAlarm =
    hosts.length === 1 && category && category !== "normal"
      ? { host: hosts[0]!.toLowerCase(), category, vmId: input.vmId ?? null, markedId: str(d.falseAlarm) ?? null }
      : undefined;
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: FINDING_SEVERITY_TO_VERDICT[input.status] ?? null,
    source: d.kind === "scan" ? "AI scan" : "AI review",
    message: explanation ? `${input.summary}. ${explanation}` : input.summary,
    agent: input.vmName,
    type: "finding",
    status: input.status,
    // The run on the firewall that produced it: its id is the finding id (ai/trace-store.ts).
    ...(input.vmId && input.dedupeKey?.startsWith("ai:") ? { review: { vmId: input.vmId, runId: input.dedupeKey.slice(3) } } : {}),
    ...(falseAlarm ? { falseAlarm } : {}),
    link: { href: findingHref(input.id), label: "Details" },
    ...(input.review && FINDING_CHECK[input.review] ? { check: { status: input.review, ...FINDING_CHECK[input.review]! } } : {}),
    ...(input.repeats && input.repeats > 0 ? { repeats: { count: input.repeats, lastAt: input.repeatLast ? new Date(input.repeatLast).toISOString() : occurredAt } } : {}),
  };
}

/** How a call the firewall stopped reads in the row (docs/plans/connector-inspection.md §6). */
const CONNECTOR_WHY: Record<string, string> = {
  action_blocked: "blocked by an integration rule",
  app_needs_approval: "waiting for a person",
  queued_for_approval: "held for Send",
  blocked_by_content_rule: "stopped by a content rule",
  result_stopped_by_content_rule: "ran, result stopped by a content rule",
  // The MCP server gate (docs/plans/mcp-servers.md §5).
  not_given: "this agent wasn’t given the server",
  credential_refused: "the server refused the firewall’s credential",
  reauth_required: "the firewall must sign in again",
  server_unreachable: "the server didn’t answer",
  batch_refused: "tool calls sent in a batch",
  check_unavailable: "the firewall couldn’t check it",
  approval_unavailable: "nobody could be asked to approve it",
};

/**
 * One `agent_activity` connector_run row: an app call an agent made through the firewall, as the
 * gate decided it and the runtime ran it (one row for both). The source slot names the app, since
 * the call left from the firewall and there is no egress rule or proxy decision behind it.
 */
export function deriveConnectorRunRow(input: NetworkInput): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const code = str(d.errorCode);
  const caller = str(d.route) ?? str(d.caller);
  const ms = typeof d.durationMs === "number" ? ` · ${d.durationMs < 1000 ? `${d.durationMs} ms` : `${(d.durationMs / 1000).toFixed(1)} s`}` : "";
  const why = code ? (CONNECTOR_WHY[code] ?? code) : null;
  const app = str(d.appName) ?? str(d.service);
  const rule = str(d.rule);
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: auditVerdict(input.status),
    source: app ?? "app",
    message: `${input.summary}${why ? ` (${why})` : d.after === "asked" ? " (approved by a person)" : d.after === "held" ? " (sent on by a person)" : caller && caller !== "http" && caller !== "mcp_server" && caller !== "mcp_proxy" ? ` · via ${caller.toUpperCase()}` : ""}${rule && (d.by === "app_rule" || d.by === "content_rule") ? ` · rule: ${rule}` : ""}${ms}`,
    agent: input.vmName,
    type: "connector",
    status: d.decision === "held" ? "held" : (AUDIT_STATUS_LABEL[input.status] ?? input.status),
    rule,
    ...(app ? { app: { name: app, home: str(d.appHome) } } : {}),
  };
}

/**
 * One `agent_activity` brain row (docs/plans/gbrain.md §10): an agent's call to the organization's
 * brain (the agent is the row's box, the operation the message), or the brain's nightly run (the
 * brain is the row's box, and the message says what it did and what it cost), or what a person did on
 * the brain's own pages (who, from the firewall's list of browsers, and what: never the page).
 */
export function deriveBrainRow(input: NetworkInput & { source: string }): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const cycle = input.source === "brain_cycle";
  const page = input.source === "brain_page";
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: auditVerdict(input.status),
    // An outside app's call (T-219): the app's name, under the person who connected it.
    source: cycle ? "Nightly run" : page ? "Brain pages" : (str(d.client) ?? "Brain"),
    message: input.summary,
    agent: page ? (str(d.who) ?? input.vmName) : (input.vmName ?? str(d.actor)),
    type: cycle ? "brain_cycle" : page ? "brain_page" : "brain_call",
    status: AUDIT_STATUS_LABEL[input.status] ?? input.status,
  };
}

/** One `agent_activity` mcp_call row: a tool an MCP client or an agent called on the console. */
export function deriveMcpRow(input: NetworkInput & { source: string }): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: auditVerdict(input.status),
    source: str(d.client) ?? (input.vmName ? "agent" : "MCP"),
    message: str(d.tool) ?? input.summary,
    agent: input.vmName ?? str(d.actor),
    type: "mcp",
    status: AUDIT_STATUS_LABEL[input.status] ?? input.status,
  };
}

/** One `agent_activity` tool_action / agent_run row -> the shape the Activity page renders. */
export function deriveAuditRow(input: NetworkInput & { source: string }): ActivityRow {
  const d = input.detail ?? {};
  const occurredAt = input.occurredAt instanceof Date ? input.occurredAt.toISOString() : input.occurredAt;
  const isRun = input.source === "agent_run";
  const agentId = str(d.agentId);
  return {
    id: input.id,
    createdAt: occurredAt,
    verdict: auditVerdict(input.status),
    // The source slot shows which OpenClaw agent (profile) acted.
    source: agentId ?? "agent",
    message: isRun ? "agent run" : (str(d.toolName) ?? input.summary),
    agent: input.vmName,
    type: isRun ? "run" : "tool",
    status: AUDIT_STATUS_LABEL[input.status] ?? input.status,
  };
}
