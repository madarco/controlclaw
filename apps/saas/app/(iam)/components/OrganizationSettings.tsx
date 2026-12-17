"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { KV, Sec, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { getRoleDisplayName, type MemberRole } from "@/lib/permissions";
import { orpc } from "@/lib/orpc.client";
import {
  ORGANIZATION_NAME_MAX,
  renameOrganizationSchema,
  type OrganizationSettings as OrganizationSettingsData,
  type RenameOrganizationInput,
} from "../lib/organizations.schema";

export interface OrganizationSettingsApi {
  rename: (input: RenameOrganizationInput) => Promise<{ name: string; changed: boolean }>;
}

interface OrganizationSettingsProps {
  organization: OrganizationSettingsData;
  /** The viewer's role in this organization. */
  role: MemberRole;
  /** Owners and admins. Everyone else gets the same page with the field disabled. */
  canEdit: boolean;
  /** Injected in the demo page; defaults to the real oRPC client. */
  api?: OrganizationSettingsApi;
  /** Called instead of `router.refresh()` — the demo uses it. */
  onRenamed?: (name: string) => void;
  /** Demo only: start with this text in the field, validated. */
  initialDraft?: string;
  /** Demo only: render the saving state. */
  forceSaving?: boolean;
  /** More sections under Details (the problems email). */
  children?: React.ReactNode;
}

const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "long",
  day: "numeric",
  // Fixed so the server render and the browser agree.
  timeZone: "UTC",
});

/**
 * Settings → Organization: the organization's name, and who you are in it.
 *
 * The sidebar switcher and the header are rendered by the console layout on the server, so a save
 * calls `router.refresh()`: the layout re-reads the name and the switcher shows it without a reload.
 */
export function OrganizationSettings({
  organization,
  role,
  canEdit,
  api,
  onRenamed,
  initialDraft,
  forceSaving = false,
  children,
}: OrganizationSettingsProps) {
  const router = useRouter();
  const client: OrganizationSettingsApi = api ?? orpc.organizations;
  const [savedName, setSavedName] = useState(organization.name);
  const [saving, setSaving] = useState(false);

  const form = useForm<RenameOrganizationInput>({
    resolver: zodResolver(renameOrganizationSchema),
    defaultValues: { name: initialDraft ?? organization.name },
    mode: "onChange",
  });

  useEffect(() => {
    if (initialDraft !== undefined) void form.trigger("name");
  }, [initialDraft, form]);

  const draft = form.watch("name");
  const dirty = draft.trim() !== savedName;
  const busy = saving || forceSaving;

  const onSubmit = async (values: RenameOrganizationInput) => {
    setSaving(true);
    try {
      const result = await client.rename({ name: values.name });
      setSavedName(result.name);
      form.reset({ name: result.name });
      toast.success(result.changed ? "Organization renamed" : "The name is unchanged");
      if (onRenamed) onRenamed(result.name);
      else router.refresh();
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t rename the organization");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ConsolePage data-testid="org-settings-page">
      <PageHead
        title="Organization"
        sub="The name your team sees in the console, the organization switcher and the emails ControlClaw sends."
      />

      <Sec title="Name" className="mt-2" data-testid="org-settings-name-section">
        <div className="rounded-xl border border-line bg-surface p-4 sm:p-5">
          <Form {...form}>
            <form id="org-settings-form" onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem className="max-w-md">
                    <FormLabel>Organization name</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="org-settings-name"
                        autoComplete="organization"
                        disabled={!canEdit || busy}
                        {...field}
                      />
                    </FormControl>
                    <FormMessage data-testid="org-settings-error" />
                  </FormItem>
                )}
              />
              {canEdit ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    data-testid="org-settings-save"
                    disabled={!dirty || busy || !form.formState.isValid}
                  >
                    {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                    {busy ? "Saving…" : "Save name"}
                  </Button>
                  {dirty && !busy ? (
                    <Button type="button" variant="ghost" onClick={() => form.reset({ name: savedName })}>
                      Cancel
                    </Button>
                  ) : null}
                  <span className="ml-auto text-[12px] tabular-nums text-ink-2">
                    {draft.trim().length}/{ORGANIZATION_NAME_MAX}
                  </span>
                </div>
              ) : (
                <StatusLine data-testid="org-settings-readonly">
                  Only an owner or admin can change the name.
                </StatusLine>
              )}
            </form>
          </Form>
        </div>
      </Sec>

      <Sec title="Details">
        <div className="rounded-xl border border-line bg-surface px-4 py-1 sm:px-5">
          <KV
            data-testid="org-settings-details"
            rows={[
              ["Your role", getRoleDisplayName(role)],
              ["Plan", organization.planLabel],
              ["Created", dateFormat.format(new Date(organization.createdAt))],
            ]}
          />
        </div>
      </Sec>
      {children}
    </ConsolePage>
  );
}
