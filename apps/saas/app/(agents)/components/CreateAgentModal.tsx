"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { billingFlags } from "@/lib/billing/flags";
import { AlertTriangle, Archive, CheckCircle2, Cpu, KeyRound, LayoutTemplate, Loader2, ShieldCheck, Zap } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import { AGENT_TEMPLATES, autoSlug } from "../lib/agent-templates";
import { useAgentDomainLabel } from "./AgentDomainProvider";
import { createAgentSchema, type AgentQuota, type AgentTemplate, type CreateAgentInput, type CreatedAgent, type PlacementOptions } from "../lib/agents.schema";
import type { BackupChoiceView, RecoveryKeyRequirement } from "@/app/(backups)/lib/backups.schema";
import { newAgentCodeSentence, type NewAgentModelView } from "@/app/(llm)/lib/llm.schema";
import { RecoveryKeyReveal } from "@/app/(backups)/components/RecoveryKeyReveal";
import { useNewRecoveryKey } from "@/app/(backups)/components/useNewRecoveryKey";
import { typedSavedPhrase } from "@/app/(backups)/lib/recovery-key";
import { formatBytes } from "@/app/(backups)/lib/backups.schema";
import { ChoiceCard, ChoiceGrid } from "./ChoiceCard";
import { PlacementPicker } from "./PlacementPicker";
import { DockerPlacement, readyDockerHosts, unusableDockerHosts, type DockerPlacementValue } from "@/app/(vm)/components/DockerPlacement";
import { useDockerAgents } from "@/lib/self-hosted-context";
import type { DockerHostView } from "@/app/(vm)/lib/docker/docker-hosts.types";
import { ProvisioningProgress, ProvisioningTemplateSteps } from "./ProvisioningProgress";
import { templateSettled, useAgentTemplate, waitingTemplateView } from "@/app/(templates)/components/TemplateSteps";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";
import type { OrgTemplateChoice, OrgTemplateFile } from "@/app/(templates)/lib/org-templates.schema";
import { OrgTemplateNotice } from "@/app/(templates)/components/OrgTemplateNotice";
import { StartSkillsNotice, useStartSkills } from "@/app/(skills)/components/StartSkillsNotice";
import type { StartSkillView } from "@/app/(skills)/lib/skill-installs.schema";
import { templateRuns } from "@/app/(templates)/lib/system-templates";

/**
 * "New OpenClaw agent" modal — the console's create-agent flow.
 * Design: theme/dash/dashboard-agents.jsx `CreateAgentModal`.
 *
 * Phases: [recovery →] form → submitting → provisioning (polls the VM) → ready | error.
 *
 * `recovery` comes first only for an organization with no recovery key and no boxes yet: the first
 * agent's disk, and its firewall's, are sealed to that key, so it is made here, in the browser,
 * before anything is built (docs/plans/disk-encryption.md §7.1). Onboarding asks for it too; this is
 * for an organization that got past onboarding without one.
 * The VM keeps provisioning server-side if the user closes mid-flight.
 */

type Phase = "recovery" | "form" | "submitting" | "provisioning" | "ready" | "error";

/** Injectable API so the demo page and tests can drive the flow without hitting Hetzner. */
/** The browser's IANA time zone, or nothing when it does not say. */
function browserTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export type CreateAgentApi = {
  createAgent(input: CreateAgentInput): Promise<CreatedAgent>;
  getVm(input: { id: string }): Promise<{ status: string; errorMessage?: string | null }>;
  getAgentQuota(): Promise<AgentQuota>;
  /** Backups the organisation could start this agent from. Empty (or absent) hides the picker. */
  listBackupChoices?(): Promise<BackupChoiceView[]>;
  /** Whether a recovery key has to be saved first. Absent means "no" (older callers, most demos). */
  getRecoveryKeyRequirement?(): Promise<RecoveryKeyRequirement>;
  /** Sizes, locations and live stock. Absent hides "Size and location" (older callers, some demos). */
  getPlacement?(): Promise<PlacementOptions>;
  /** What the new agent will answer with. Absent hides the line (older callers, some demos). */
  getNewAgentModel?(): Promise<NewAgentModelView>;
  /** Save the org's first recovery key: both PUBLIC halves. The secret never leaves the dialog. */
  setFirstRecoveryKey?(keys: { recoveryPublicKey: string; recoverySigningPublicKey: string }): Promise<{ fingerprint: string }>;
  /** How applying the agent's template is going. Absent leaves its steps waiting (older callers, some demos). */
  getAgentTemplate?(input: { vmId: string }): Promise<AgentTemplateView>;
  /** The organization's own templates. Absent, or empty, shows only the system ones. */
  listOrgTemplates?(): Promise<OrgTemplateChoice[]>;
  /** The files of one of them, so the scripts it runs can be read before Create. */
  getOrgTemplateFiles?(id: string): Promise<{ hash: string; files: OrgTemplateFile[] }>;
  /** Which of the secrets one of the organization's templates refers to are missing now. Asked when the template is picked. */
  getOrgTemplateSecrets?(id: string): Promise<{ missing: string[] } | { unchecked: true } | { noFirewall: true } | null>;
  /** The organization's skills a new agent starts with. Absent, or empty, shows nothing. */
  listStartSkills?(): Promise<StartSkillView[]>;
  /** A self-hosted console's Docker hosts (docs/plans/docker-provider.md). Absent, refused or none ready hides "Where it runs". */
  listDockerHosts?(): Promise<{ enabled: boolean; hosts: DockerHostView[] }>;
};

const defaultApi: CreateAgentApi = {
  createAgent: (input) => orpc.agents.createAgent(input),
  getVm: (input) => orpc.vm.getVm(input),
  getAgentQuota: () => orpc.agents.getAgentQuota(),
  listBackupChoices: () => orpc.backups.choices(),
  getRecoveryKeyRequirement: () => orpc.backups.keyRequirement(),
  setFirstRecoveryKey: (keys) => orpc.backups.setFirstKey(keys),
  getPlacement: () => orpc.agents.getPlacement(),
  getNewAgentModel: () => orpc.llm.newAgentModel(),
  getAgentTemplate: (input) => orpc.templates.forAgent(input),
  listOrgTemplates: () => orpc.templates.org.choices(),
  getOrgTemplateFiles: (id) => orpc.templates.org.get({ id }),
  getOrgTemplateSecrets: (id) => orpc.templates.org.secrets({ id }),
  listStartSkills: () => orpc.skills.directory.forNewAgents(),
  listDockerHosts: () => orpc.dockerHosts.list(),
};

/** The first template in the list is the one a new agent starts from. */
const DEFAULT_TEMPLATE = AGENT_TEMPLATES[0].id;
/** What is sent as the template when the agent starts from a backup: the one that does nothing. */
const NO_TEMPLATE: AgentTemplate = "blank";

/** A new agent starts from a template or from a backup, never both. */
type StartFrom = "template" | "backup";

const POLL_MS = 3000;

export function CreateAgentModal({
  open,
  onOpenChange,
  quota: quotaProp,
  onCreated,
  onReady,
  api = defaultApi,
  initialBackupId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null while the quota is still loading. */
  quota: AgentQuota | null;
  onCreated?: (agent: CreatedAgent) => void;
  onReady?: (agent: CreatedAgent) => void;
  api?: CreateAgentApi;
  /** Pick this backup once the list loads (a deep link). Ignored if it is not in the list or needs the recovery key. */
  initialBackupId?: string;
}) {
  const domainLabel = useAgentDomainLabel();
  const [phase, setPhase] = useState<Phase>("form");
  const [agent, setAgent] = useState<CreatedAgent | null>(null);
  // What was chosen for the agent being built: its template's steps are listed while it boots.
  const [chosen, setChosen] = useState<{ template: string; note?: string } | null>(null);
  const [vmStatus, setVmStatus] = useState("creating");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Server-refreshed quota after a FORBIDDEN, so the footer flips to the upgrade state in place.
  const [quotaOverride, setQuotaOverride] = useState<AgentQuota | null>(null);
  // Backups the org could start from. Loaded when the dialog opens; an empty list hides the choice.
  const [backups, setBackups] = useState<BackupChoiceView[] | null>(null);
  // The organization's own templates, listed under the system ones. Empty until loaded, and for a caller without the API.
  const [orgTemplates, setOrgTemplates] = useState<OrgTemplateChoice[]>([]);
  // Which of the two is shown and sent. The other side keeps what was picked in it.
  const [startFrom, setStartFrom] = useState<StartFrom>("template");
  // What the org has to do about its recovery key first. null while it is being asked.
  const [keyNeed, setKeyNeed] = useState<RecoveryKeyRequirement | null>(null);
  // Sizes, locations and stock. null while loading; `false` once we know the caller has no such API.
  const [placement, setPlacement] = useState<PlacementOptions | null>(null);
  const [placementOffered, setPlacementOffered] = useState(true);
  // Docker hosts that passed their check, and where this agent goes: null is ControlClaw's own machines.
  const [dockerHosts, setDockerHosts] = useState<DockerHostView[]>([]);
  const [dockerWhere, setDockerWhere] = useState<DockerPlacementValue>({ hostId: null, dockerInside: false });
  // Docker hosts the box image cannot run on, shown with why.
  const [unusableHosts, setUnusableHosts] = useState<ReturnType<typeof unusableDockerHosts>>([]);
  // A Docker create is named with its host's own setting (`.internal` with no public address), not
  // the console's VM_DOMAIN_SUFFIX.
  const dockerHostPicked = dockerWhere.hostId ? dockerHosts.find((h) => h.id === dockerWhere.hostId) : undefined;
  const shownDomain = dockerHostPicked ? `.${dockerHostPicked.domainSuffix ?? "internal"}` : domainLabel;
  const dockerCreateOn = useDockerAgents();
  // undefined while loading or when the caller has no such API; null when there is no default.
  const [newModel, setNewModel] = useState<NewAgentModelView | undefined>(undefined);
  const [typedSaved, setTypedSaved] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const { recoveryKey, failed: keyFailed } = useNewRecoveryKey(open && phase === "recovery");
  const slugTouched = useRef(false);
  // Callers may pass an inline `api` object; keep it in a ref so its identity changing between
  // renders never restarts the polling effect.
  const apiRef = useRef(api);
  apiRef.current = api;

  const quota = quotaOverride ?? quotaProp;

  const form = useForm<CreateAgentInput>({
    resolver: zodResolver(createAgentSchema),
    mode: "onChange",
    defaultValues: { name: "", slug: "", template: DEFAULT_TEMPLATE, note: "", channels: [] },
  });

  // Fresh form every time the dialog opens.
  useEffect(() => {
    if (!open) return;
    form.reset({ name: "", slug: "", template: DEFAULT_TEMPLATE, note: "", channels: [] });
    slugTouched.current = false;
    setPhase("form");
    setAgent(null);
    setChosen(null);
    setVmStatus("creating");
    setErrorMessage(null);
    setQuotaOverride(null);
    setBackups(null);
    setOrgTemplates([]);
    setStartFrom("template");
    setKeyNeed(null);
    setTypedSaved("");
    setKeyError(null);
    setKeyBusy(false);
    setPlacement(null);
    setNewModel(undefined);
    setDockerHosts([]);
    setUnusableHosts([]);
    setDockerWhere({ hostId: null, dockerInside: false });
    let cancelled = false;
    // Only when the server said this console creates agents in Docker: the cloud is never asked.
    if (dockerCreateOn)
      void apiRef.current
      .listDockerHosts?.()
      .then((r) => {
        if (cancelled || !r.enabled) return;
        const ready = readyDockerHosts(r.hosts);
        setDockerHosts(ready);
        setUnusableHosts(unusableDockerHosts(r.hosts));
      })
      // The cloud refuses: no Docker hosts there.
      .catch(() => undefined);
    void apiRef.current
      .getNewAgentModel?.()
      .then((m) => !cancelled && setNewModel(m))
      .catch(() => undefined);
    // Size and location. The form's defaults come from here, so the section is filled in before it
    // is ever opened — and a caller without the API simply does not get the section.
    const placementApi = apiRef.current.getPlacement;
    setPlacementOffered(!!placementApi);
    if (placementApi) {
      void placementApi()
        .then((opts) => {
          if (cancelled) return;
          setPlacement(opts);
          // Only onto an untouched form: a submit already in flight keeps what it was given.
          form.setValue("size", opts.defaults.size);
          form.setValue("location", opts.defaults.location);
        })
        .catch(() => {
          // Unresolvable options are not a reason to block creating an agent: leaving both fields
          // unset makes the server choose the same defaults it would have chosen anyway.
          if (!cancelled) setPlacementOffered(false);
        });
    }
    void (apiRef.current.getRecoveryKeyRequirement?.() ?? Promise.resolve<RecoveryKeyRequirement>({ state: "not_needed" }))
      .then((need) => {
        if (cancelled) return;
        setKeyNeed(need);
        // Only from the untouched form: a submit already under way must land where it started.
        // A console that creates agents in Docker asks only when the agent goes somewhere with an
        // encrypted disk (`onSubmit`): a Docker box has none, and nothing else uses the key yet.
        if (need.state === "needed" && !dockerCreateOn) setPhase((p) => (p === "form" ? "recovery" : p));
      })
      // Unknown is treated as "no": the create call is still refused server-side if a key is needed,
      // with a message that says so.
      .catch(() => !cancelled && setKeyNeed({ state: "not_needed" }));
    // Best effort too: without them the system templates are still there.
    void apiRef.current.listOrgTemplates?.().then((list) => !cancelled && setOrgTemplates(list), () => undefined);
    // Best effort: an organisation with backups off, or a deployment with no store, simply has none.
    void apiRef.current
      .listBackupChoices?.()
      .then((list) => {
        if (cancelled) return;
        setBackups(list);
        const preset = list.find((b) => b.backupId === initialBackupId && !b.needsRecoveryKey);
        if (preset && !form.getValues("restoreFromBackupId")) form.setValue("restoreFromBackupId", preset.backupId);
        // A backup that is already picked is what the dialog opens on.
        if (form.getValues("restoreFromBackupId")) setStartFrom("backup");
      })
      .catch(() => !cancelled && setBackups([]));
    return () => {
      cancelled = true;
    };
  }, [open, form, initialBackupId, dockerCreateOn]);

  const saveRecoveryKey = async () => {
    if (!recoveryKey || !api.setFirstRecoveryKey) return;
    setKeyBusy(true);
    setKeyError(null);
    try {
      const { fingerprint } = await api.setFirstRecoveryKey({
        recoveryPublicKey: recoveryKey.publicKey,
        recoverySigningPublicKey: recoveryKey.signingPublicKey,
      });
      setKeyNeed({ state: "set", fingerprint });
      setPhase("form");
    } catch (error) {
      setKeyError((error as Error).message || "Couldn’t save your recovery key");
    } finally {
      setKeyBusy(false);
    }
  };

  // Poll the VM while it provisions. `/api/vm-agent/ready` is what flips status to "running".
  useEffect(() => {
    if (phase !== "provisioning" || !agent) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const vm = await apiRef.current.getVm({ id: agent.id });
        if (cancelled) return;
        setVmStatus(vm.status);
        if (vm.status === "running") {
          setPhase("ready");
          onReady?.(agent);
        } else if (vm.status === "error") {
          setErrorMessage(vm.errorMessage ?? null);
          setPhase("error");
        }
      } catch {
        /* transient — keep polling */
      }
    };
    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [phase, agent, onReady]);

  // The agent applies its template after it is running, so this is asked for past "ready", every
  // five seconds, until the agent has reported or the dialog is closed.
  const hasTemplateApi = !!api.getAgentTemplate;
  const chosenOrg = orgTemplates.find((t) => t.id === chosen?.template) ?? null;
  const reported = useAgentTemplate({
    vmId: agent?.id,
    enabled: open && hasTemplateApi && (phase === "provisioning" || phase === "ready") && !!waitingTemplateView(chosen?.template, null, chosenOrg),
    load: (input) => apiRef.current.getAgentTemplate!(input),
  });
  // Until the first answer, the template's own steps, all waiting.
  const templateView = agent && reported?.template ? reported : waitingTemplateView(chosen?.template, chosen?.note, chosenOrg);

  const hasBackups = !!backups?.length;
  const fromBackup = hasBackups && startFrom === "backup";
  // The organization's skills a new agent starts with: read while the dialog is open, shown under
  // the template, and sent with Create as the versions that were shown.
  const startSkills = useStartSkills(api.listStartSkills ? () => apiRef.current.listStartSkills!() : undefined, open);
  const skillsReady = fromBackup || startSkills.ready;

  const onSubmit = async (values: CreateAgentInput) => {
    // A self-hosted console's agent on ControlClaw's own machines: its disk is encrypted, so the key first.
    if (!dockerWhere.hostId && keyNeed?.state === "needed") {
      setPhase("recovery");
      return;
    }
    setPhase("submitting");
    try {
      // Only the chosen side is sent. From a backup: no template steps and no note. From a
      // template: no restore, whatever was picked on the other side. An empty note is no note.
      const sent: CreateAgentInput = fromBackup
        ? { ...values, template: NO_TEMPLATE, note: undefined }
        : { ...values, note: values.note?.trim() || undefined, restoreFromBackupId: undefined, ...(startSkills.shown ? { startSkills: startSkills.shown } : {}) };
      // The browser's time zone, for a template that schedules something (a morning brief at 08:00).
      const where = dockerWhere.hostId ? { dockerHostId: dockerWhere.hostId, dockerInside: dockerWhere.dockerInside, location: undefined } : { dockerHostId: undefined, dockerInside: undefined };
      const created = await api.createAgent({ ...sent, ...where, timeZone: browserTimeZone() });
      setChosen({ template: sent.template, note: sent.note });
      setAgent(created);
      setVmStatus(created.status);
      onCreated?.(created);
      setPhase("provisioning");
    } catch (error) {
      const err = error as { code?: string; message?: string; data?: AgentQuota };
      if (err.code === "PRECONDITION_FAILED") {
        // The skills for new agents are not the ones this dialog showed. Nothing was created: they are read again and shown.
        void startSkills.reload(true);
        toast.error(err.message || "The skills for new agents changed. Check the updated list, then create the agent.");
      } else if (err.code === "CONFLICT") {
        form.setError("slug", { message: err.message || "That subdomain is taken. Pick another one." });
      } else if (err.code === "FORBIDDEN") {
        // Refresh the quota so the footer explains why, rather than a bare toast.
        setQuotaOverride(err.data ?? (await api.getAgentQuota().catch(() => null)));
        toast.error(err.message || "You’ve used every agent your plan includes.");
      } else {
        toast.error(err.message || "Couldn’t create the agent. Try again.");
      }
      setPhase("form");
    }
  };

  const dismiss = () => {
    if (phase === "provisioning") {
      toast.info("Provisioning continues in the background. Follow it on the Agents page.");
    }
    onOpenChange(false);
  };

  const template = form.watch("template");
  const pickedOrg = orgTemplates.find((t) => t.id === template) ?? null;
  const pickedBackupId = form.watch("restoreFromBackupId");
  const slug = form.watch("slug");
  const busy = phase === "submitting";
  // An org with a firewall but no key sets it from Backups, through the firewall; not from here.
  // Only for an agent that gets an encrypted disk: a Docker box has none.
  const keyViaBackups = keyNeed?.state === "needed_via_backups" && !dockerWhere.hostId;
  // With no Hetzner (`console_setup`), the first Docker host is where it goes unless another is picked.
  useEffect(() => {
    if (quota?.reason === "console_setup" && dockerHosts.length && !dockerWhere.hostId) setDockerWhere({ hostId: dockerHosts[0].id, dockerInside: false });
  }, [quota?.reason, dockerHosts, dockerWhere.hostId]);
  // A Docker host needs none of the Hetzner settings the `console_setup` hold is about.
  const dockerCreate = !!dockerWhere.hostId;
  const canCreate = ((quota?.canCreate ?? false) || (dockerCreate && quota?.reason === "console_setup")) && !keyViaBackups;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Never yank the dialog away mid-request; other phases close normally.
        if (busy || keyBusy) return;
        if (!next) dismiss();
        else onOpenChange(true);
      }}
    >
      <DialogContent className="gap-0 p-0 sm:max-w-[580px]" data-testid="create-agent-modal">
        <DialogHeader className="space-y-1 px-[22px] pb-[14px] pt-5 text-left">
          <DialogTitle className="text-[17px]">
            {phase === "ready" ? "Your agent is live" : phase === "error" ? "Setup failed" : phase === "recovery" ? "First, your recovery key" : "New agent"}
          </DialogTitle>
          <DialogDescription className="text-[13px]">
            {phase === "recovery"
              ? "Your agents’ disks are encrypted. This key opens them if every box is down at the same time, and it opens your backups. Your browser creates it, and ControlClaw never sees it."
              : phase === "form" || phase === "submitting"
              ? "ControlClaw sets up a private machine with OpenClaw, behind your firewall."
              : phase === "provisioning"
                ? "Setting up its machine. This takes about a minute."
                : phase === "ready"
                  ? templateView && !templateSettled(templateView)
                    ? "It is ready to receive messages, and is now applying its template."
                    : "It is ready to receive messages."
                  : "ControlClaw couldn’t create the machine."}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[70vh] overflow-y-auto px-[22px] pb-1">
          {phase === "recovery" ? (
            <div className="grid gap-3 pb-2" data-testid="create-agent-recovery-key">
              <RecoveryKeyReveal recoveryKey={recoveryKey} failed={keyFailed} typed={typedSaved} onTypedChange={setTypedSaved} idPrefix="create-rk" />
              {keyError ? (
                <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block" role="alert">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{keyError}</span>
                </div>
              ) : null}
            </div>
          ) : phase === "form" || phase === "submitting" ? (
            <Form {...form}>
              <form id="create-agent-form" onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                <div className="grid grid-cols-1 gap-3 min-[460px]:grid-cols-2">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Agent name</FormLabel>
                        <FormControl>
                          <Input
                            {...field}
                            placeholder="Acme Support Bot"
                            autoFocus
                            maxLength={63}
                            data-testid="agent-name"
                            onChange={(e) => {
                              field.onChange(e);
                              // Keep the subdomain in sync until the user edits it directly.
                              if (!slugTouched.current) {
                                form.setValue("slug", autoSlug(e.target.value), { shouldValidate: true });
                              }
                            }}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="slug"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Subdomain</FormLabel>
                        <FormControl>
                          <div className="flex overflow-hidden rounded-[10px] border border-input focus-within:ring-2 focus-within:ring-ring/40">
                            <Input
                              {...field}
                              placeholder="support"
                              maxLength={63}
                              data-testid="agent-slug"
                              className="rounded-none border-0 shadow-none focus-visible:ring-0"
                              onChange={(e) => {
                                slugTouched.current = true;
                                field.onChange(e.target.value.toLowerCase());
                              }}
                            />
                            <span className="flex items-center border-l border-input bg-bg-2 px-3 font-mono text-[12.5px] text-ink-2">
                              {shownDomain}
                            </span>
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                {hasBackups ? (
                  <Segmented<StartFrom>
                    value={startFrom}
                    onChange={setStartFrom}
                    disabled={busy}
                    options={[
                      { value: "template", label: "Start from a template", "data-testid": "create-agent-from-template" },
                      { value: "backup", label: "Start from a backup", "data-testid": "create-agent-from-backup" },
                    ]}
                    data-testid="create-agent-start-from"
                  />
                ) : null}

                {fromBackup ? (
                  <FormField
                    control={form.control}
                    name="restoreFromBackupId"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Backup</FormLabel>
                        <div className="grid gap-1.5" data-testid="create-agent-backup-picker">
                          {(backups ?? []).map((b) => (
                            <BackupChoice
                              key={b.backupId}
                              selected={field.value === b.backupId}
                              disabled={b.needsRecoveryKey}
                              onClick={() => field.onChange(b.backupId)}
                              title={b.vmName}
                              sub={
                                b.needsRecoveryKey
                                  ? "Needs your recovery key. Restore it from the new agent’s Backups tab instead."
                                  : `${backupDate(b.startedAt)} · ${formatBytes(b.plainBytes)}`
                              }
                            />
                          ))}
                        </div>
                        <FormDescription className="text-[12.5px]">
                          {field.value
                            ? "ControlClaw creates the agent empty and restores this backup into it a few minutes later. Your firewall asks you to confirm the restore."
                            : "Choose a backup to start from."}
                        </FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                ) : (
                  <>
                    <FormField
                      control={form.control}
                      name="template"
                      render={({ field }) => (
                        <FormItem>
                          {/* With backups the control above already says it. */}
                          {hasBackups ? null : <FormLabel>Start from a template</FormLabel>}
                          <ChoiceGrid cols={2}>
                            {AGENT_TEMPLATES.map((t) => (
                              <ChoiceCard
                                key={t.id}
                                icon={t.Icon}
                                name={t.name}
                                sub={t.sub}
                                selected={template === t.id}
                                onClick={() => field.onChange(t.id)}
                              />
                            ))}
                          </ChoiceGrid>
                          {orgTemplates.length ? (
                            <div className="pt-2" data-testid="create-agent-org-templates">
                              <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">Your organization’s templates</div>
                              <ChoiceGrid cols={2}>
                                {orgTemplates.map((t) => (
                                  <ChoiceCard key={t.id} icon={LayoutTemplate} name={t.name} sub={t.sub} selected={template === t.id} onClick={() => field.onChange(t.id)} />
                                ))}
                              </ChoiceGrid>
                            </div>
                          ) : null}
                          {pickedOrg ? (
                            <OrgTemplateNotice
                              key={pickedOrg.id}
                              runs={templateRuns(pickedOrg)}
                              before="you create the agent"
                              load={api.getOrgTemplateFiles ? () => apiRef.current.getOrgTemplateFiles!(pickedOrg.id) : undefined}
                              secrets={api.getOrgTemplateSecrets ? () => apiRef.current.getOrgTemplateSecrets!(pickedOrg.id) : undefined}
                            />
                          ) : null}
                          <StartSkillsNotice state={startSkills.state} changed={startSkills.changed} onRetry={() => void startSkills.reload()} />
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="note"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            Note <span className="font-normal text-ink-2">(optional)</span>
                          </FormLabel>
                          <FormControl>
                            <Input {...field} value={field.value ?? ""} placeholder="for Anna, sales" maxLength={200} autoComplete="off" data-testid="agent-note" />
                          </FormControl>
                          <FormDescription className="text-[12.5px]">
                            One line about this agent. The template can use it, for example in the agent’s instructions.
                          </FormDescription>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </>
                )}

                <DockerPlacement
                  hosts={dockerHosts}
                  unusable={unusableHosts}
                  value={dockerWhere}
                  onChange={setDockerWhere}
                  cloudLabel={quota?.reason === "console_setup" ? null : "ControlClaw's machines"}
                />

                {placementOffered && !dockerCreate ? (
                  <PlacementPicker
                    options={placement}
                    value={{
                      size: form.watch("size") ?? placement?.defaults.size ?? "standard",
                      location: form.watch("location") ?? placement?.defaults.location ?? "nbg1",
                    }}
                    onChange={(next) => {
                      form.setValue("size", next.size as CreateAgentInput["size"]);
                      form.setValue("location", next.location as CreateAgentInput["location"]);
                    }}
                    idPrefix="create-agent"
                  />
                ) : null}

                {newModel !== undefined ? <NewAgentModel model={newModel} dockerHostPicked={!!dockerWhere.hostId} /> : null}

                {keyViaBackups ? (
                  <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[12.5px] text-block" data-testid="create-agent-key-via-backups">
                    <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Set a recovery key before creating this agent. Its disk is encrypted, and the key is how you recover it.{" "}
                      <Link href="/settings/backups" className="font-medium underline underline-offset-2">
                        Set it in Backups
                      </Link>
                    </span>
                  </div>
                ) : null}

                <div className="flex gap-3 rounded-xl border border-brand/20 bg-brand-soft px-4 py-[14px]">
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-surface text-brand-soft-fg">
                    <ShieldCheck size={16} />
                  </span>
                  <div className="text-[13px] text-ink-2">
                    Your <strong className="text-ink">AI firewall</strong> and{" "}
                    <strong className="text-ink">security rules</strong> apply to this agent from the start. Connect
                    integrations once it’s live.
                  </div>
                </div>
              </form>
            </Form>
          ) : (
            <div className="py-2">
              {phase === "ready" ? (
                <div className="space-y-4">
                  <div className="flex gap-3 rounded-xl border border-allow-fg/20 bg-allow-soft px-4 py-[14px]">
                    <CheckCircle2 size={18} className="mt-px shrink-0 text-allow-fg" />
                    <div className="min-w-0 text-[13px] text-ink-2 [overflow-wrap:anywhere]">
                      <strong className="text-ink">{agent?.displayName}</strong> is live at{" "}
                      <span className="font-mono text-[12.5px]">{agent?.hostname}</span>
                      .
                    </div>
                  </div>
                  <ProvisioningTemplateSteps view={templateView} running className="border-t-0 pt-0" />
                </div>
              ) : (
                <ProvisioningProgress status={vmStatus} errorMessage={errorMessage} template={templateView} />
              )}
            </div>
          )}
        </div>

        <DialogFooter className="mt-[14px] flex items-center gap-2 border-t border-line bg-bg-2 px-[22px] py-4 sm:justify-start">
          {phase === "recovery" ? (
            <>
              <div className="mr-auto text-[12.5px] text-ink-2">Your browser sends only the public half to ControlClaw.</div>
              <Button type="button" variant="outline" onClick={dismiss} disabled={keyBusy}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="brand"
                onClick={() => void saveRecoveryKey()}
                disabled={keyBusy || !recoveryKey || !typedSavedPhrase(typedSaved)}
                data-testid="create-agent-recovery-submit"
              >
                {keyBusy ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />} Save key and continue
              </Button>
            </>
          ) : phase === "form" || phase === "submitting" ? (
            <>
              <div className="mr-auto text-[12.5px] text-ink-2" data-testid="agent-quota-note">
                {!quota ? (
                  "Checking your plan…"
                ) : canCreate ? (
                  <>Ready in about a minute{billingFlags.enabled ? ` · billed per the ${quota.planLabel} plan` : null}</>
                ) : quota.holdMessage ? (
                  <>
                    {quota.holdMessage}
                    {quota.reason === "payment_due" ? (
                      <>
                        {" "}
                        {/* A full page load: it redirects to Stripe's page for the invoice. */}
                        <a href="/api/payments/first-invoice" className="font-medium text-brand underline underline-offset-2">
                          Pay now
                        </a>
                      </>
                    ) : quota.reason === "confirm_payment" ? (
                      <>
                        {" "}
                        <Link href={billingFlags.confirmPaymentPath} className="font-medium text-brand underline underline-offset-2">
                          Review
                        </Link>
                      </>
                    ) : null}
                  </>
                ) : quota.reason === "no_subscription" ? (
                  <>
                    No plan yet ·{" "}
                    <Link href={quota.upgradeHref} className="font-medium text-brand underline underline-offset-2">
                      Pick a plan
                    </Link>
                  </>
                ) : (
                  <>
                    {quota.used}/{quota.included} agents used on {quota.planLabel} ·{" "}
                    <Link href={quota.upgradeHref} className="font-medium text-brand underline underline-offset-2">
                      Upgrade plan
                    </Link>
                  </>
                )}
              </div>
              <Button type="button" variant="outline" onClick={dismiss} disabled={busy}>
                Cancel
              </Button>
              <Button
                type="submit"
                form="create-agent-form"
                variant="brand"
                disabled={busy || !canCreate || !form.formState.isValid || (fromBackup && !pickedBackupId) || !skillsReady}
                data-testid="create-agent-submit"
              >
                <Zap size={14} /> {busy ? "Creating…" : "Create agent"}
              </Button>
            </>
          ) : (
            <>
              <div className="mr-auto text-[12.5px] text-ink-2">
                {phase === "provisioning" ? "You can close this. Provisioning continues in the background." : null}
              </div>
              <Button type="button" variant={phase === "ready" ? "brand" : "outline"} onClick={dismiss}>
                {phase === "ready" ? "Done" : "Close"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Which model the agent will answer with, said before it is created, so a confirmation code for it
 * is never a surprise. An organisation already using that provider on another agent gets none: the
 * firewall applies the same, already-approved credential as part of creating the agent (T-103).
 */
function NewAgentModel({ model, dockerHostPicked }: { model: NewAgentModelView; dockerHostPicked: boolean }) {
  return (
    <div className="flex gap-2.5 rounded-[10px] border border-line px-3.5 py-2.5 text-[12.5px] text-ink-2" data-testid="create-agent-model">
      <Cpu className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      {model ? (
        <span>
          It will answer with <strong className="text-ink">{model.providerName} {model.model}</strong>, your organization’s default.
          {/* A container firewall on this console's Docker sends no codes (T-27): nothing to say about them. */}
          {!newAgentCodeSentence(model.firewall, dockerHostPicked)
            ? null
            : model.inUse
              ? " Your other agents already use it, so it is normally set up without a confirmation code."
              : " If someone in your organization receives confirmation codes, your firewall sends them one to approve it."}
        </span>
      ) : (
        <span>Your organization has no model yet. Pick one on the agent’s Model page once it is live.</span>
      )}
    </div>
  );
}

/** A backup's start time as the picker shows it: "2026-09-28 14:05 UTC". */
function backupDate(startedAt: string): string {
  return `${startedAt.slice(0, 16).replace("T", " ")} UTC`;
}

/** One row of the "Start from a backup" picker. Plain on purpose: it is a list, not a gallery. */
function BackupChoice({
  selected,
  disabled = false,
  onClick,
  title,
  sub,
}: {
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
  title: string;
  sub: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      className={
        "flex w-full items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition-colors " +
        (disabled
          ? "cursor-not-allowed border-line bg-bg-2 opacity-60"
          : selected
            ? "border-brand bg-brand-soft"
            : "border-line hover:border-ink-2/40")
      }
    >
      <Archive className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-2" />
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-ink">{title}</span>
        <span className="block text-[12.5px] text-ink-2">{sub}</span>
      </span>
    </button>
  );
}
