"use client";

import Link from "next/link";
import { useState } from "react";
import { LayoutTemplate, Plus } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Card, EmptyState } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { orgTemplateNameSchema, ORG_TEMPLATE_LIMIT, shortHash, type OrgTemplateListItem } from "../lib/org-templates.schema";

/**
 * The Templates page (docs/features/agent-templates.md): the organization's own templates, with
 * rename and delete. Owners and admins only; the page is not shown to anyone else.
 */

export type OrgTemplateActions = {
  rename: (id: string, name: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function OrgTemplatesList({ items, actions, newTemplate }: { items: OrgTemplateListItem[]; actions?: OrgTemplateActions; /** The "New template" button with its choices (`NewTemplateMenu`). Left out: a plain link to a blank template. */ newTemplate?: React.ReactNode }) {
  const [renaming, setRenaming] = useState<OrgTemplateListItem | null>(null);
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState<OrgTemplateListItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const full = items.length >= ORG_TEMPLATE_LIMIT;
  const sections = (["template", "bundle"] as const).map((kind) => ({ kind, list: items.filter((t) => t.kind === kind) }));
  const nameProblem = orgTemplateNameSchema.safeParse(name).error?.issues[0]?.message ?? null;

  const run = async (what: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await what();
      done();
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHead
        title="Templates"
        sub="Your organization’s own agent templates. Pick one when you create an agent, or apply one to a running agent."
        actions={
          full ? null : newTemplate ? (
            newTemplate
          ) : (
            <Button asChild variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" data-testid="org-template-new">
              <Link href="/dashboard/templates/new">
                <Plus className="h-[15px] w-[15px]" />
                New template
              </Link>
            </Button>
          )
        }
      />
      {full ? <p className="mb-4 text-[13px] text-ink-2">You have {ORG_TEMPLATE_LIMIT} templates, the most an organization can have. Delete one to add another.</p> : null}

      {sections.map(({ kind, list }) => (
        <div key={kind} className={kind === "bundle" ? "mt-8" : undefined} data-testid={`org-templates-section-${kind}`}>
          {kind === "bundle" ? (
            <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-[15px] font-semibold text-ink">Bundles</h2>
                <p className="mt-0.5 max-w-[70ch] text-[13px] text-ink-2">
                  A bundle is a small template for one tool or integration. A template names the bundles it uses, and you can apply a bundle to a running agent beside its template.
                </p>
              </div>
              {full ? null : (
                <Button asChild variant="outline" className="h-[36px] gap-[7px] rounded-[10px] px-[14px]" data-testid="org-bundle-new">
                  <Link href="/dashboard/templates/new?kind=bundle">
                    <Plus className="h-[15px] w-[15px]" />
                    New bundle
                  </Link>
                </Button>
              )}
            </div>
          ) : null}
          <Card data-testid={kind === "bundle" ? "org-bundles-list" : "org-templates-list"}>
            {list.length === 0 ? (
              kind === "bundle" ? (
                <div className="px-5 py-4 text-[13px] text-ink-2" data-testid="org-bundles-empty">
                  No bundles yet.
                </div>
              ) : (
                <EmptyState icon={LayoutTemplate} title="No templates of your own yet" data-testid="org-templates-empty">
                  A template is a list of steps that sets up an agent: its instructions, plugins, settings and scripts. The 5 built-in templates are in the New agent dialog. Write your own here.
                </EmptyState>
              )
            ) : (
              <ul className="divide-y divide-line">
            {list.map((t) => (
              <li key={t.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 py-4" data-testid="org-template-row">
                <div className="min-w-0 flex-1 basis-[16rem]">
                  <Link href={`/dashboard/templates/${t.id}`} className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere] hover:underline" data-testid="org-template-name">
                    {t.name}
                  </Link>
                  {t.description ? <p className="mt-0.5 line-clamp-2 text-[13px] text-ink-2 [overflow-wrap:anywhere]">{t.description}</p> : null}
                  {t.kind === "bundle" && t.slug ? (
                    <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="org-bundle-slug">
                      A template uses it as <code className="font-mono text-[12px] text-ink">uses: [bundles/{t.slug}]</code>
                      {t.usedIn.length ? `. Used by ${t.usedIn.join(", ")}` : ". No template uses it yet"}
                    </p>
                  ) : null}
                  {t.uses.length ? (
                    <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="org-template-uses">
                      Uses {t.uses.map((u) => u.name).join(", ")}
                      {t.uses.some((u) => u.newer) ? (
                        <span className="text-ask-fg"> · a newer version of {t.uses.filter((u) => u.newer).map((u) => u.name).join(", ")} exists</span>
                      ) : null}
                    </p>
                  ) : null}
                  <p className="mt-1 text-[12.5px] text-ink-2">
                    {plural(t.steps, "step", "steps")}
                    {t.runSteps ? `, ${t.runSteps === 1 ? "1 runs a script" : `${t.runSteps} run a script`}` : ""}
                    {" · "}
                    {t.usedBy ? `on ${plural(t.usedBy, "agent", "agents")}` : "on no agent"}
                    {" · saved "}
                    <RelativeTime date={t.createdAt} />
                    {t.createdBy ? ` by ${t.createdBy}` : ""}
                    {" · version "}
                    <code className="font-mono text-[12px]" title={t.hash}>
                      {shortHash(t.hash)}
                    </code>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/dashboard/templates/${t.id}`}>View</Link>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!actions}
                    onClick={() => {
                      setError(null);
                      setName(t.name);
                      setRenaming(t);
                    }}
                    data-testid="org-template-rename"
                  >
                    Rename
                  </Button>
                  <Button size="sm" variant="ghost" disabled={!actions} onClick={() => (setError(null), setDeleting(t))} data-testid="org-template-delete">
                    Delete
                  </Button>
                </div>
              </li>
            ))}
              </ul>
            )}
          </Card>
        </div>
      ))}

      <Dialog open={!!renaming} onOpenChange={(open) => !open && !busy && setRenaming(null)}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>Rename template</DialogTitle>
          </DialogHeader>
          <form
            id="org-template-rename-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (renaming && !nameProblem) void run(() => actions!.rename(renaming.id, name.trim()), () => setRenaming(null));
            }}
          >
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus aria-label="Name" data-testid="org-template-rename-input" />
            <p className="mt-2 text-[12.5px] text-ink-2">Only the name changes. Agents with this template keep showing the name it had when it was applied.</p>
            {nameProblem && name ? <p className="mt-1 text-[12.5px] text-block-fg">{nameProblem}</p> : null}
            {error ? <p className="mt-1 text-[12.5px] text-block-fg">{error}</p> : null}
          </form>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenaming(null)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" form="org-template-rename-form" disabled={busy || !!nameProblem || name.trim() === renaming?.name} data-testid="org-template-rename-save">
              Rename
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleting} onOpenChange={(open) => !open && !busy && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes the template and its files from ControlClaw. Nobody can choose or apply it any more.
              {deleting?.usedBy ? ` ${deleting.usedBy === 1 ? "The agent that has" : `The ${deleting.usedBy} agents that have`} it keep${deleting.usedBy === 1 ? "s" : ""} what it set up.` : ""} You can’t undo this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="text-[12.5px] text-block-fg">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                if (deleting) void run(() => actions!.remove(deleting.id), () => setDeleting(null));
              }}
              data-testid="org-template-delete-confirm"
            >
              Delete template
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
