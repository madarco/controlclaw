"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, ChevronsUpDown, CreditCard, Loader2, Plus, ShieldCheck } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { getRoleDisplayName, type MemberRole } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import type { OrganizationSummary } from "../lib/organizations.schema";
import { useSelfHosted } from "@/lib/self-hosted-context";

export interface OrgSwitcherApi {
  setActive: (input: { organizationId: string }) => Promise<OrganizationSummary>;
  create: (input: { name: string }) => Promise<OrganizationSummary>;
}

interface OrgSwitcherProps {
  organizations: OrganizationSummary[];
  activeOrganizationId: string;
  /** Plan of the active organization, shown under its name ("Starter", "No plan yet"…). */
  activePlan?: string;
  /** Set when the active organization has no plan and the viewer may pick one: adds "Pick a plan". */
  pickPlanHref?: string;
  /** Injected in the demo page; defaults to the real oRPC client. */
  api?: OrgSwitcherApi;
  /** Called instead of reloading the page — the demo uses it. */
  onSwitched?: (organizationId: string) => void;
  /**
   * The console has one organization (a self-hosted console, docs/features/self-hosted.md): the
   * block names it and nothing opens. Defaults to what the console layout says.
   */
  single?: boolean;
}

/**
 * The organization block at the top of the console sidebar: which organization you are in, the
 * others you belong to, and a way to start a new one.
 *
 * Switching reloads the page rather than refreshing the router: the session cookie carries the
 * active organization, and every server component on screen was rendered for the previous one.
 */
export function OrgSwitcher({
  organizations,
  activeOrganizationId,
  activePlan,
  pickPlanHref,
  api,
  onSwitched,
  single,
}: OrgSwitcherProps) {
  const selfHosted = useSelfHosted();
  const oneOrganization = single ?? selfHosted;
  const [busy, setBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");

  const active = organizations.find((o) => o.id === activeOrganizationId);
  const activeName = active?.name ?? "Workspace";
  const roleName = active ? getRoleDisplayName(active.role as MemberRole) : undefined;
  const subtitle = activePlan ?? roleName;

  const client: OrgSwitcherApi = api ?? orpc.organizations;

  const call = async (fn: () => Promise<OrganizationSummary>, failure: string): Promise<OrganizationSummary | null> => {
    setBusy(true);
    try {
      return await fn();
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : failure);
      setBusy(false);
      return null;
    }
  };

  const done = (org: OrganizationSummary) => {
    if (onSwitched) {
      onSwitched(org.id);
      setBusy(false);
      return;
    }
    window.location.href = "/dashboard";
  };

  const handleSwitch = async (organizationId: string) => {
    if (organizationId === activeOrganizationId || busy) return;
    const org = await call(() => client.setActive({ organizationId }), "Couldn’t switch organizations. Try again.");
    if (org) done(org);
  };

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      toast.error("Organization name must be at least 2 characters");
      return;
    }
    const org = await call(() => client.create({ name: trimmed }), "Couldn’t create the organization");
    if (!org) return;
    setCreateOpen(false);
    setName("");
    done(org);
  };

  const identity = (subtitle: string | undefined) => (
    <>
      <span className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] bg-ink text-white">
        {busy ? <Loader2 className="h-[15px] w-[15px] animate-spin" /> : <ShieldCheck className="h-[15px] w-[15px]" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold leading-[1.2] text-ink" data-testid="org-switcher-name">
          {activeName}
        </span>
        {subtitle ? <span className="block text-[11px] text-ink-2" data-testid="org-switcher-plan">{subtitle}</span> : null}
      </span>
    </>
  );

  // One organization: nothing to switch to and none to create, so the name is all there is.
  if (oneOrganization) {
    return (
      <div data-testid="org-switcher-single" className="mt-1 mb-[10px] flex w-full items-center gap-[9px] rounded-[10px] border border-transparent px-[10px] py-[9px] text-left">
        {/* No plans on a console with one organization: the line under the name is the viewer's role. */}
        {identity(roleName)}
      </div>
    );
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="org-switcher-trigger"
            className="mt-1 mb-[10px] flex w-full items-center gap-[9px] rounded-[10px] border border-transparent px-[10px] py-[9px] text-left hover:border-line hover:bg-bg"
          >
            {identity(subtitle)}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-ink-2/60" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[230px]" data-testid="org-switcher-menu">
          <DropdownMenuLabel className="text-[11px] uppercase tracking-[0.06em] text-ink-2">
            Organizations
          </DropdownMenuLabel>
          {organizations.map((org) => (
            <DropdownMenuItem
              key={org.id}
              data-testid={`org-switcher-item-${org.id}`}
              onSelect={() => handleSwitch(org.id)}
              className="gap-2"
            >
              <Check className={cn("h-4 w-4 shrink-0", org.id === activeOrganizationId ? "opacity-100" : "opacity-0")} />
              <span className="min-w-0 flex-1 truncate">{org.name}</span>
              <span className="text-[11px] text-ink-2">{getRoleDisplayName(org.role as MemberRole)}</span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          {pickPlanHref ? (
            <DropdownMenuItem asChild className="gap-2">
              <Link href={pickPlanHref} data-testid="org-switcher-pick-plan">
                <CreditCard className="h-4 w-4" />
                Pick a plan
              </Link>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem data-testid="org-switcher-create" onSelect={() => setCreateOpen(true)} className="gap-2">
            <Plus className="h-4 w-4" />
            Create organization
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent data-testid="create-org-dialog">
          <DialogHeader>
            <DialogTitle>Create organization</DialogTitle>
            <DialogDescription>
              You become its owner. It starts empty, with no agents and no firewall until you create the first agent.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="org-name">Name</Label>
            <Input
              id="org-name"
              data-testid="create-org-name"
              value={name}
              placeholder="Acme Inc"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleCreate();
              }}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button data-testid="create-org-submit" onClick={handleCreate} disabled={busy}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
