"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, CheckCircle2, ChevronRight, Copy, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { JsonFileDrop, readFileText, UNREADABLE_FILE, type JsonFileNote } from "@/components/JsonFileDrop";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  audienceExpires,
  DRIVE_SCOPE_CHOICES,
  GMAIL_SCOPE_CHOICES,
  GOOGLE_AUDIENCE_CHOICES,
  GOOGLE_SERVICE_CATALOG,
  parseOauthClientJson,
  redirectUriMissing,
  SERVICE_ACCOUNT_FILE_MESSAGE,
  type DriveScopeId,
  type GmailScopeId,
  type GoogleAudienceId,
  type GoogleConnectRequest,
  type GoogleServiceId,
  type GoogleView,
} from "../lib/google.schema";
import { GoogleClientHelp } from "./GoogleClientHelp";

/**
 * Everything Google has to be told before it will show a consent screen: the OAuth client, which
 * services the agents get, and how much of Gmail and Drive.
 *
 * It is one form and not four steps because `google.connect` is one call — the scopes are baked into
 * the consent Google gives, so they are all chosen here or they are chosen again by reconnecting.
 * It was a dialog on the Integrations page before this; the page is its own screen now, so it is
 * inline, and the copy and the field names are unchanged.
 */

export type ConnectFormValues = {
  clientId: string;
  clientSecret: string;
  projectId: string;
  services: GoogleServiceId[];
  gmailScope: GmailScopeId;
  driveScope: DriveScopeId;
  audience: GoogleAudienceId;
  vmIds: string[];
};

export function GoogleClientForm({
  view,
  busy,
  error,
  reconnect,
  blockedReason,
  prefill = null,
  onCancel,
  onSubmit,
}: {
  view: GoogleView;
  busy: boolean;
  error: string | null;
  reconnect: boolean;
  /**
   * Why the firewall cannot take this right now, or null. The submit is off while it is set: the
   * server refuses anyway, and a filled-in form answered with "Insufficient permissions" or a
   * conflict is a worse way to find out than a sentence under the button.
   */
  blockedReason: string | null;
  /**
   * What the last attempt asked for, when it failed. It wins over the connected account's values:
   * the person is fixing that attempt, usually by unticking one service, and should not have to
   * pick everything again. The secret is never in it and has to be typed again.
   */
  prefill?: GoogleConnectRequest | null;
  onCancel: (() => void) | null;
  onSubmit: (values: ConnectFormValues) => void;
}) {
  const account = view.account;
  const from = prefill ?? account;
  const [clientId, setClientId] = useState(from?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [projectId, setProjectId] = useState(from?.projectId ?? "");
  const [services, setServices] = useState<GoogleServiceId[]>(from?.services.length ? from.services : ["gmail", "calendar"]);
  const [gmailScope, setGmailScope] = useState<GmailScopeId>(from?.gmailScope ?? "read-send");
  const [driveScope, setDriveScope] = useState<DriveScopeId>(from?.driveScope ?? "readonly");
  const [audience, setAudience] = useState<GoogleAudienceId>(from?.audience ?? "external_production");
  const [vmIds, setVmIds] = useState<string[]>(view.agents.filter((a) => a.granted).map((a) => a.vmId));
  const [fileNote, setFileNote] = useState<JsonFileNote | null>(null);
  // The file is the way in, so the typed fields start folded away. They open when the file fills
  // them, so the person sees what was read, and when there is already a client id to show.
  const [manualOpen, setManualOpen] = useState(!!from?.clientId);

  const toggle = <T,>(list: T[], value: T): T[] => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  /** The file never leaves the browser: it fills the fields below and is dropped. */
  const readFile = async (file: File | null | undefined) => {
    if (!file) return;
    const text = await readFileText(file);
    if (text === null) {
      setFileNote({ tone: "bad", text: UNREADABLE_FILE });
      return;
    }
    const parsed = parseOauthClientJson(text);
    if (typeof parsed === "string") {
      // A service account key is the other Google integration's file, so say where it goes.
      setFileNote({
        tone: "bad",
        text: parsed === SERVICE_ACCOUNT_FILE_MESSAGE ? (
          <>
            {parsed}{" "}
            <Link href="/dashboard/integrations/drive-folders" className="font-medium underline" data-testid="google-json-to-drive">
              Set up Drive folders →
            </Link>
          </>
        ) : (
          parsed
        ),
      });
      return;
    }
    setClientId(parsed.clientId);
    setClientSecret(parsed.clientSecret);
    if (parsed.projectId) setProjectId(parsed.projectId);
    setManualOpen(true);
    setFileNote(
      redirectUriMissing(parsed, view.redirectUri)
        ? {
            tone: "warn",
            text: `Read ${file.name}. That client does not list ${view.redirectUri} as a redirect URI, so Google will refuse the sign-in until you add it.`,
          }
        : { tone: "ok", text: `Read ${file.name}. The client id and secret are filled in below.` },
    );
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4" data-testid="google-client-form">
      <div className="rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">
        It’s better to use a <strong>dedicated Google account</strong> for your agents, not your own. You can still share your Calendar and Drive files
        with it, read-only or read-write, and forward your email to it. With Gmail on, the agents also get their own address, so you can write to them or
        forward them documents.
      </div>

      <GoogleClientHelp redirectUri={view.redirectUri} />

      <RedirectUriLine uri={view.redirectUri} />

      <JsonFileDrop
        testId="google-json"
        title="Drop your client_secret_*.json here"
        hint="The file Google gives you when you create the OAuth client. Your browser reads it here and never uploads it."
        note={fileNote}
        onFile={readFile}
      />

      <div className="grid gap-3" data-testid="google-manual">
        <button
          type="button"
          onClick={() => setManualOpen((v) => !v)}
          className="flex w-full items-center gap-1.5 text-left text-[13px]"
          aria-expanded={manualOpen}
          data-testid="google-manual-toggle"
        >
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-ink-2 transition-transform", manualOpen && "rotate-90")} />
          <span className="font-medium text-ink">Enter the client ID and secret by hand</span>
          {!manualOpen && clientId ? <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-2">{clientId}</span> : null}
        </button>
        {manualOpen ? (
          <div className="grid gap-4 pl-5" data-testid="google-manual-fields">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="google-client-id">Client ID</Label>
              <Input
                id="google-client-id"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="1234567890-abc.apps.googleusercontent.com"
                autoComplete="off"
                data-testid="google-client-id"
              />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="google-client-secret">Client secret</Label>
              <Input
                id="google-client-secret"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="GOCSPX-…"
                autoComplete="off"
                data-testid="google-client-secret"
              />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
              <Label htmlFor="google-project-id">
                Cloud project ID <span className="font-normal text-ink-2">(optional)</span>
              </Label>
              <Input id="google-project-id" value={projectId} onChange={(e) => setProjectId(e.target.value)} placeholder="acme-agents" autoComplete="off" data-testid="google-project-id" />
              <div className="text-[11.5px] text-ink-2">Only needed if an API asks you to bill usage to a project. Leave it empty unless a call fails asking for one.</div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        <Label>Services</Label>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          {GOOGLE_SERVICE_CATALOG.map((s) => (
            <label key={s.id} className="flex items-start gap-2 text-[13px] text-ink">
              <Checkbox checked={services.includes(s.id)} onCheckedChange={() => setServices((v) => toggle(v, s.id))} data-testid={`google-service-${s.id}`} />
              <span>
                <span className="font-medium">{s.name}</span><span className="text-ink-2">: {s.blurb}</span>
                <span className="block text-[11.5px] text-ink-2">Enable the {s.api} in your project first.</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      {services.includes("gmail") ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="google-gmail-scope">How much of Gmail</Label>
          <NativeSelect
            id="google-gmail-scope"
            className="h-9 w-full min-w-0 rounded-md border border-line bg-surface px-2 text-[13px]"
            value={gmailScope}
            onChange={(e) => setGmailScope(e.target.value as GmailScopeId)}
            data-testid="google-gmail-scope"
          >
            {GMAIL_SCOPE_CHOICES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </NativeSelect>
          <div className="text-[11.5px] text-ink-2" data-testid="google-gmail-scope-blurb">
            {GMAIL_SCOPE_CHOICES.find((c) => c.id === gmailScope)?.blurb}
          </div>
        </div>
      ) : null}

      {services.some((s) => s === "drive" || s === "sheets" || s === "docs") ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label htmlFor="google-drive-scope">How much of Drive</Label>
          <NativeSelect
            id="google-drive-scope"
            className="h-9 w-full min-w-0 rounded-md border border-line bg-surface px-2 text-[13px]"
            value={driveScope}
            onChange={(e) => setDriveScope(e.target.value as DriveScopeId)}
            data-testid="google-drive-scope"
          >
            {DRIVE_SCOPE_CHOICES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </NativeSelect>
          <div className="text-[11.5px] text-ink-2" data-testid="google-drive-scope-blurb">
            {DRIVE_SCOPE_CHOICES.find((c) => c.id === driveScope)?.blurb} Sheets and Docs follow this choice.
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        <Label htmlFor="google-audience">How your OAuth app is published</Label>
        <NativeSelect
          id="google-audience"
          className="h-9 w-full min-w-0 rounded-md border border-line bg-surface px-2 text-[13px]"
          value={audience}
          onChange={(e) => setAudience(e.target.value as GoogleAudienceId)}
          data-testid="google-audience"
        >
          {GOOGLE_AUDIENCE_CHOICES.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </NativeSelect>
        <div className={cn("text-[11.5px]", audienceExpires(audience) ? "text-ask" : "text-ink-2")} data-testid="google-audience-blurb">
          {GOOGLE_AUDIENCE_CHOICES.find((c) => c.id === audience)?.blurb}
        </div>
        {audienceExpires(audience) ? (
          <div className="text-[11.5px] text-ask" data-testid="google-audience-advice">
            Publish it in the Cloud console under APIs &amp; Services → OAuth consent screen, and pick <strong>In production</strong>. Unverified is fine: you see
            the warning screen once.
          </div>
        ) : null}
      </div>

      {view.agents.length > 0 ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
          <Label>Agents that can use it</Label>
          {view.agents.map((a) => (
            <label key={a.vmId} className="flex items-center gap-2 text-[13px] text-ink">
              <Checkbox checked={vmIds.includes(a.vmId)} onCheckedChange={() => setVmIds((v) => toggle(v, a.vmId))} data-testid={`google-grant-${a.name}`} />
              <span className="truncate">{a.displayName || a.name}</span>
            </label>
          ))}
          <div className="text-[11.5px] text-ink-2">You can change this afterwards.</div>
        </div>
      ) : null}

      {error ? <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg">{error}</div> : null}

      {blockedReason ? (
        <div className="rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg" data-testid="google-connect-blocked">
          {blockedReason}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={busy || !!blockedReason || !clientId.trim() || !clientSecret.trim() || services.length === 0}
          onClick={() =>
            onSubmit({ clientId: clientId.trim(), clientSecret: clientSecret.trim(), projectId: projectId.trim(), services, gmailScope, driveScope, audience, vmIds })
          }
          data-testid="google-connect-submit"
        >
          {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="mr-1 h-3.5 w-3.5" />}
          Save and continue
        </Button>
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy} data-testid="google-connect-cancel">
            {reconnect ? "Keep the current one" : "Cancel"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The one address that has to be registered at Google, next to a button that copies it. */
export function RedirectUriLine({ uri }: { uri: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5" data-testid="google-redirect-uri">
      <Label>Authorized redirect URI</Label>
      <div className="flex items-center gap-2 rounded-xl border border-line bg-bg-2 px-3 py-2">
        <code className="min-w-0 flex-1 break-all font-mono text-[12px] text-ink">{uri}</code>
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0"
          data-testid="google-redirect-copy"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(uri);
              setCopied(true);
              timer.current = setTimeout(() => setCopied(false), 1500);
            } catch {
              // A browser that refuses the clipboard still shows the address, which is selectable.
            }
          }}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span className="ml-1.5">{copied ? "Copied" : "Copy"}</span>
        </Button>
      </div>
      <div className="text-[11.5px] text-ink-2">
        Paste this into your OAuth client in the Cloud console, under Authorized redirect URIs. Google refuses the sign-in unless it’s listed exactly as shown.
      </div>
    </div>
  );
}

