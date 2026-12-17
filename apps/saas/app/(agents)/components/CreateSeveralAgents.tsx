"use client";

import { AlertTriangle, LayoutTemplate, Loader2, Trash2, Upload, Users } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { billingFlags } from "@/lib/billing/flags";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AlertCard, Segmented } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { BATCH_MAX_ROWS, CSV_MAX_CHARS, memberRows, parseBatchCsv, type BatchPreview, type BatchRowInput, type BatchStartInput } from "../lib/agent-batch";
import { useAgentDomainLabel } from "./AgentDomainProvider";
import { AGENT_TEMPLATES } from "../lib/agent-templates";
import type { PlacementOptions } from "../lib/agents.schema";
import { OrgTemplateNotice } from "@/app/(templates)/components/OrgTemplateNotice";
import { StartSkillsNotice, useStartSkills } from "@/app/(skills)/components/StartSkillsNotice";
import type { StartSkillView } from "@/app/(skills)/lib/skill-installs.schema";
import type { OrgTemplateChoice, OrgTemplateFile } from "@/app/(templates)/lib/org-templates.schema";
import { templateRuns } from "@/app/(templates)/lib/system-templates";
import { ChoiceCard, ChoiceGrid } from "./ChoiceCard";
import { PlacementPicker } from "./PlacementPicker";

/**
 * "Create several agents": one template, one size and location, and a list of agents from the
 * organization's members or from CSV rows (`docs/features/agent-templates.md`).
 *
 * The list is always shown before anything is created, checked by the server, with what is wrong
 * next to each row. One Confirm creates every row that has no problem; the rows are created one
 * after another on the server, and the batch page shows how each one is doing.
 */

export type BatchMember = { id: string; name: string; email: string };

export type CreateSeveralApi = {
  preview(rows: BatchRowInput[]): Promise<BatchPreview>;
  start(input: BatchStartInput): Promise<{ batchId: string }>;
  listMembers(): Promise<BatchMember[]>;
  getPlacement?(): Promise<PlacementOptions>;
  /** The organization's own templates. Absent, or empty, shows only the system ones. */
  listOrgTemplates?(): Promise<OrgTemplateChoice[]>;
  getOrgTemplateFiles?(id: string): Promise<{ hash: string; files: OrgTemplateFile[] }>;
  /** Which of the secrets one of the organization's templates refers to are missing now. Asked when the template is picked. */
  getOrgTemplateSecrets?(id: string): Promise<{ missing: string[] } | { unchecked: true } | { noFirewall: true } | null>;
  /** The organization's skills a new agent starts with. Absent, or empty, shows nothing. */
  listStartSkills?(): Promise<StartSkillView[]>;
};

const liveApi: CreateSeveralApi = {
  preview: (rows) => orpc.agentBatch.preview({ rows }),
  start: (input) => orpc.agentBatch.start(input),
  listMembers: async () => (await orpc.members.list()).filter((m) => m.user).map((m) => ({ id: m.id, name: m.user!.name, email: m.user!.email })),
  getPlacement: () => orpc.agents.getPlacement(),
  listOrgTemplates: () => orpc.templates.org.choices(),
  getOrgTemplateFiles: (id) => orpc.templates.org.get({ id }),
  getOrgTemplateSecrets: (id) => orpc.templates.org.secrets({ id }),
  listStartSkills: () => orpc.skills.directory.forNewAgents(),
};

type Source = "members" | "csv";
type Row = BatchRowInput & { key: string };

const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

let keySeq = 0;
const withKeys = (rows: BatchRowInput[], prefix: string): Row[] => rows.map((r) => ({ ...r, key: `${prefix}-${keySeq++}` }));

export function CreateSeveralAgents({
  open,
  onOpenChange,
  onStarted,
  api = liveApi,
  initial,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called with the new batch once it is confirmed. */
  onStarted: (batchId: string) => void;
  api?: CreateSeveralApi;
  /** The demo page opens the dialog with a list already in it. */
  initial?: { source?: Source; csv?: string; template?: string };
}) {
  const domainLabel = useAgentDomainLabel();
  const apiRef = useRef(api);
  apiRef.current = api;
  const [source, setSource] = useState<Source>(initial?.source ?? "members");
  const [members, setMembers] = useState<BatchMember[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [csv, setCsv] = useState(initial?.csv ?? "");
  const [dropped, setDropped] = useState(0);
  const [rows, setRows] = useState<Row[]>([]);
  const [template, setTemplate] = useState<string>(initial?.template ?? AGENT_TEMPLATES[0]!.id);
  const [orgTemplates, setOrgTemplates] = useState<OrgTemplateChoice[]>([]);
  const [placement, setPlacement] = useState<PlacementOptions | null>(null);
  const [placementOffered, setPlacementOffered] = useState(true);
  const [place, setPlace] = useState<{ size: string; location: string } | null>(null);
  const [preview, setPreview] = useState<BatchPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // Start clean each time it opens.
  useEffect(() => {
    if (!open) return;
    setSource(initial?.source ?? "members");
    setPicked(new Set());
    setCsv(initial?.csv ?? "");
    setDropped(0);
    setPreview(null);
    setBusy(false);
    setPlace(null);
    setTemplate(initial?.template ?? AGENT_TEMPLATES[0]!.id);
    if (initial?.csv) {
      const parsed = parseBatchCsv(initial.csv);
      setRows(withKeys(parsed.rows, "csv"));
      setDropped(parsed.dropped);
    } else setRows([]);
    let live = true;
    apiRef.current
      .listMembers()
      .then((list) => live && setMembers(list))
      .catch(() => live && setMembers([]));
    // Best effort: without them the system templates are still there.
    void apiRef.current.listOrgTemplates?.().then((list) => live && setOrgTemplates(list), () => undefined);
    const getPlacement = apiRef.current.getPlacement;
    if (!getPlacement) setPlacementOffered(false);
    else
      getPlacement()
        .then((options) => live && setPlacement(options))
        .catch(() => live && setPlacementOffered(false));
    return () => {
      live = false;
    };
    // `initial` is read when the dialog opens, not followed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // The server checks the list a moment after it stops changing.
  const rowsKey = useMemo(() => JSON.stringify(rows.map((r) => [r.name, r.slug, r.note ?? ""])), [rows]);
  useEffect(() => {
    if (!open) return;
    if (!rows.length) {
      setPreview(null);
      setChecking(false);
      return;
    }
    let live = true;
    setChecking(true);
    const timer = setTimeout(() => {
      apiRef.current
        .preview(rows.map(({ name, slug, note }) => ({ name, slug, ...(note ? { note } : {}) })))
        .then((result) => live && setPreview(result))
        .catch((error: { message?: string }) => {
          if (!live) return;
          // No answer for this list: an older answer must not stand in for it.
          setPreview(null);
          toast.error(error.message || "Couldn’t check the list. Edit a row to check it again.");
        })
        .finally(() => live && setChecking(false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `rowsKey` stands for `rows`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowsKey, open]);

  const switchSource = (next: Source) => {
    setSource(next);
    setRows([]);
    setPicked(new Set());
    setDropped(0);
  };

  const toggleMember = (member: BatchMember, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(member.id);
    else next.delete(member.id);
    setPicked(next);
    if (!on) return setRows((current) => current.filter((r) => r.key !== `m-${member.id}`));
    // Proposed with the rows already in the list, so two people with one first name differ.
    setRows((current) => {
      const taken = new Set(current.map((r) => r.slug));
      const [row] = memberRows([member]);
      let slug = row!.slug;
      for (let n = 2; taken.has(slug); n++) slug = `${row!.slug}-${n}`;
      return [...current, { ...row!, slug, key: `m-${member.id}` }];
    });
  };

  const readCsv = (text: string) => {
    const parsed = parseBatchCsv(text);
    setRows(withKeys(parsed.rows, "csv"));
    setDropped(parsed.dropped);
    if (parsed.tooLarge) toast.error("That list is too long to read. A batch takes 25 agents at most.");
    else if (!parsed.rows.length) toast.info("No rows found. Put one agent on each line: name, note, subdomain.");
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    // The same limit as a pasted list (`parseBatchCsv` checks it again, in characters).
    if (file.size > CSV_MAX_CHARS) return void toast.error("That file is too large. A batch takes 25 agents at most.");
    const text = await file.text();
    setCsv(text);
    readCsv(text);
    if (fileRef.current) fileRef.current.value = "";
  };

  const editRow = (key: string, patch: Partial<BatchRowInput>) => setRows((current) => current.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const removeRow = (key: string) => {
    setRows((current) => current.filter((r) => r.key !== key));
    if (key.startsWith("m-")) setPicked((current) => new Set([...current].filter((id) => `m-${id}` !== key)));
  };

  // The preview answers for the list as it was sent; while a newer one is on its way the old answer is not shown as current.
  const checked = preview && !checking && preview.rows.length === rows.length ? preview : null;
  const creatable = checked?.creatable ?? 0;
  // The organization's skills each agent starts with: Confirm is held until they were read, and sends the versions that were shown.
  const startSkills = useStartSkills(api.listStartSkills ? () => apiRef.current.listStartSkills!() : undefined, open);
  const canConfirm = !!checked && creatable > 0 && !checked.blocked && !checked.running && !busy && startSkills.ready;
  const atCap = rows.length >= BATCH_MAX_ROWS;

  const pickedOrg = orgTemplates.find((t) => t.id === template) ?? null;

  const confirm = async () => {
    if (!canConfirm) return;
    setBusy(true);
    try {
      const { batchId } = await apiRef.current.start({
        rows: rows.map(({ name, slug, note }) => ({ name, slug, ...(note ? { note } : {}) })),
        template: template as BatchStartInput["template"],
        // The version shown in this dialog: a template changed since is refused, not created unread.
        ...(pickedOrg ? { templateHash: pickedOrg.hash } : {}),
        ...(startSkills.shown ? { startSkills: startSkills.shown } : {}),
        ...(place ? { size: place.size as BatchStartInput["size"], location: place.location as BatchStartInput["location"] } : {}),
        timeZone: browserTimeZone(),
      });
      onOpenChange(false);
      onStarted(batchId);
    } catch (error) {
      // The skills for new agents are not the ones this dialog showed: nothing was created, and they are shown again.
      if ((error as { code?: string }).code === "PRECONDITION_FAILED") void startSkills.reload(true);
      toast.error((error as { message?: string }).message || "Couldn’t create the agents. Try again.");
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[720px]" data-testid="create-several-dialog">
        <DialogHeader className="border-b border-line px-[22px] py-[18px] text-left">
          <DialogTitle className="text-[17px]">Bulk create agents</DialogTitle>
          <DialogDescription className="text-[13px] text-ink-2">
            One agent for each person or each row, all from the same template. Up to {BATCH_MAX_ROWS} at a time; your plan’s agent limit applies to each one.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-[22px] py-[18px]">
          <section className="space-y-2.5">
            <h3 className="text-[13px] font-semibold text-ink">Who gets an agent</h3>
            <Segmented<Source>
              value={source}
              onChange={switchSource}
              disabled={busy}
              options={[
                { value: "members", label: "Members", "data-testid": "several-source-members" },
                { value: "csv", label: "A list (CSV)", "data-testid": "several-source-csv" },
              ]}
            />
            {source === "members" ? (
              <div className="rounded-[11px] border border-line" data-testid="several-members">
                {members === null ? (
                  <div className="flex items-center gap-2 px-3.5 py-3 text-[13px] text-ink-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading members…
                  </div>
                ) : members.length === 0 ? (
                  <div className="flex items-center gap-2 px-3.5 py-3 text-[13px] text-ink-2">
                    <Users className="h-3.5 w-3.5 shrink-0" /> No members to list. Use a CSV list instead.
                  </div>
                ) : (
                  <ul className="max-h-[220px] divide-y divide-line overflow-y-auto">
                    {members.map((m) => {
                      const on = picked.has(m.id);
                      return (
                        <li key={m.id}>
                          <label className={cn("flex cursor-pointer items-center gap-3 px-3.5 py-2.5", !on && atCap && "cursor-not-allowed opacity-60")}>
                            <Checkbox checked={on} disabled={busy || (!on && atCap)} onCheckedChange={(value) => toggleMember(m, value === true)} data-testid={`several-member-${m.id}`} />
                            <span className="min-w-0">
                              <span className="block truncate text-[13.5px] font-medium text-ink">{m.name || m.email}</span>
                              {m.name ? <span className="block truncate text-[12px] text-ink-2">{m.email}</span> : null}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <Textarea
                  value={csv}
                  onChange={(e) => setCsv(e.target.value)}
                  placeholder={"Anna’s agent, for Anna in sales, anna-agent\nBen’s agent, for Ben in support"}
                  rows={5}
                  maxLength={CSV_MAX_CHARS}
                  spellCheck={false}
                  disabled={busy}
                  className="font-mono text-[12.5px]"
                  data-testid="several-csv"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" disabled={busy || !csv.trim()} onClick={() => readCsv(csv)} data-testid="several-csv-read">
                    Read the list
                  </Button>
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>
                    <Upload className="h-3.5 w-3.5" /> Upload a file
                  </Button>
                  <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} data-testid="several-csv-file" />
                </div>
                <p className="text-[12.5px] text-ink-2">
                  One agent on each line: name, note, subdomain. The note and the subdomain are optional; without a subdomain, ControlClaw makes one from the name.
                </p>
              </div>
            )}
          </section>

          <section className="space-y-2.5">
            <h3 className="text-[13px] font-semibold text-ink">Template</h3>
            <ChoiceGrid cols={2}>
              {AGENT_TEMPLATES.map((t) => (
                <ChoiceCard key={t.id} icon={t.Icon} name={t.name} sub={t.sub} selected={template === t.id} disabled={busy} onClick={() => setTemplate(t.id)} />
              ))}
            </ChoiceGrid>
            {orgTemplates.length ? (
              <div className="pt-1" data-testid="create-several-org-templates">
                <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">Your organization’s templates</div>
                <ChoiceGrid cols={2}>
                  {orgTemplates.map((t) => (
                    <ChoiceCard key={t.id} icon={LayoutTemplate} name={t.name} sub={t.sub} selected={template === t.id} disabled={busy} onClick={() => setTemplate(t.id)} />
                  ))}
                </ChoiceGrid>
              </div>
            ) : null}
            {pickedOrg ? (
              <OrgTemplateNotice
                key={pickedOrg.id}
                runs={templateRuns(pickedOrg)}
                before="you create the agents"
                load={api.getOrgTemplateFiles ? () => apiRef.current.getOrgTemplateFiles!(pickedOrg.id) : undefined}
                              secrets={api.getOrgTemplateSecrets ? () => apiRef.current.getOrgTemplateSecrets!(pickedOrg.id) : undefined}
              />
            ) : null}
            <StartSkillsNotice state={startSkills.state} many changed={startSkills.changed} onRetry={() => void startSkills.reload()} />
            <p className="text-[12.5px] text-ink-2">
              The template can use each agent’s note, for example in its instructions. One confirmation covers the template’s settings for every agent in the list.
            </p>
          </section>

          {placementOffered ? (
            <PlacementPicker
              options={placement}
              value={{ size: place?.size ?? placement?.defaults.size ?? "standard", location: place?.location ?? placement?.defaults.location ?? "nbg1" }}
              onChange={setPlace}
              idPrefix="create-several"
            />
          ) : null}

          <section className="space-y-2.5" data-testid="several-list">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h3 className="text-[13px] font-semibold text-ink">The list{rows.length ? ` (${rows.length})` : ""}</h3>
              {checking ? (
                <span className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
                  <Loader2 className="h-3 w-3 animate-spin" /> Checking…
                </span>
              ) : null}
            </div>

            {dropped > 0 ? (
              <AlertCard icon={AlertTriangle} title={`${dropped} row${dropped === 1 ? "" : "s"} not added`} data-testid="several-dropped">
                A batch takes {BATCH_MAX_ROWS} agents at most. Create the rest in a second batch.
              </AlertCard>
            ) : null}
            {checked?.blocked ? (
              <AlertCard icon={AlertTriangle} title="You can’t create these agents yet" data-testid="several-blocked">
                {checked.blocked}
              </AlertCard>
            ) : null}
            {checked?.running ? (
              <AlertCard icon={AlertTriangle} title="Another batch is still in progress" data-testid="several-running">
                Wait for it to finish before starting another.{" "}
                <Link href={`/dashboard/agents/batches/${checked.running}`} className="font-medium underline underline-offset-2">
                  See the batch
                </Link>
              </AlertCard>
            ) : null}
            {checked?.warning ? (
              <AlertCard icon={AlertTriangle} title="Certificates may be slow this week" data-testid="several-cert-warning">
                {checked.warning}
              </AlertCard>
            ) : null}

            {rows.length === 0 ? (
              <div className="rounded-[11px] border border-dashed border-line px-3.5 py-5 text-center text-[13px] text-ink-2">
                {source === "members" ? "Select the members who get an agent." : "Paste rows or upload a file, then select Read the list."}
              </div>
            ) : (
              <ul className="divide-y divide-line rounded-[11px] border border-line">
                {rows.map((row, index) => {
                  const result = checked?.rows[index];
                  return (
                    <li key={row.key} className="px-3 py-3" data-testid={`several-row-${index}`}>
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)_auto]">
                        <Input
                          value={row.name}
                          onChange={(e) => editRow(row.key, { name: e.target.value })}
                          placeholder="Name"
                          aria-label="Name"
                          maxLength={63}
                          disabled={busy}
                          aria-invalid={result?.problem === "name"}
                          className="col-span-1 h-9 text-[13px]"
                        />
                        <div
                          className={cn(
                            "order-3 col-span-2 flex min-w-0 overflow-hidden rounded-md border border-input focus-within:ring-2 focus-within:ring-ring/40 sm:order-none sm:col-span-1",
                            result && ["subdomain", "duplicate", "taken"].includes(result.problem ?? "") && "border-destructive",
                          )}
                        >
                          <Input
                            value={row.slug}
                            onChange={(e) => editRow(row.key, { slug: e.target.value.toLowerCase() })}
                            placeholder="subdomain"
                            aria-label="Subdomain"
                            maxLength={63}
                            disabled={busy}
                            className="h-9 min-w-0 rounded-none border-0 font-mono text-[12.5px] shadow-none focus-visible:ring-0"
                          />
                          <span className="flex shrink-0 items-center border-l border-input bg-bg-2 px-2 font-mono text-[11.5px] text-ink-2">{domainLabel}</span>
                        </div>
                        <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0 text-ink-2" disabled={busy} onClick={() => removeRow(row.key)} aria-label={`Remove ${row.name || "this row"}`}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                        <Input
                          value={row.note ?? ""}
                          onChange={(e) => editRow(row.key, { note: e.target.value })}
                          placeholder="Note, for example: for Anna, sales"
                          aria-label="Note"
                          maxLength={200}
                          disabled={busy}
                          aria-invalid={result?.problem === "note"}
                          className="order-4 col-span-2 h-9 text-[13px] sm:col-span-3"
                        />
                      </div>
                      {result?.problem ? (
                        <p className="mt-1.5 text-[12.5px] font-medium text-block" data-testid={`several-row-problem-${index}`}>
                          Not created: {result.message}
                        </p>
                      ) : result?.warning ? (
                        <p className="mt-1.5 text-[12.5px] text-ask-fg" data-testid={`several-row-warning-${index}`}>
                          {result.warning}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <DialogFooter className="flex flex-col gap-2 border-t border-line bg-bg-2 px-[22px] py-4 sm:flex-row sm:items-center sm:justify-start">
          <div className="text-[12.5px] text-ink-2 sm:mr-auto" data-testid="several-summary">
            {!rows.length
              ? "Nothing is created until you confirm."
              : !checked
                ? "Checking the list…"
                : creatable === rows.length
                  ? `Creates ${creatable} agent${creatable === 1 ? "" : "s"}, one after another${billingFlags.enabled ? ` · billed per the ${checked.planLabel} plan` : ""}`
                  : `Creates ${creatable} of ${rows.length}${billingFlags.enabled ? ` · billed per the ${checked.planLabel} plan` : ""}`}
          </div>
          <div className="flex gap-2 max-sm:[&>*]:flex-1">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="button" variant="brand" onClick={() => void confirm()} disabled={!canConfirm} data-testid="several-confirm">
              {busy ? <Loader2 size={14} className="animate-spin" /> : null}
              {busy ? "Starting…" : creatable > 0 ? `Create ${creatable} agent${creatable === 1 ? "" : "s"}` : "Create agents"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
