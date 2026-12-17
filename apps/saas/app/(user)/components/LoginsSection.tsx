"use client";
import { CONTAINER_NO_CODE, CONTAINER_SENT_VIA, containerCode, sentViaWithoutCode } from "@controlclaw/console-ui/lib/container-code";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLink, Globe, Loader2, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { loginChange, type LoginChange, type LoginMetadata, type OnePasswordStatus } from "../lib/logins.schema";
import { LOGINS_DID_NOT_ANSWER, LOGINS_NEED_UPDATE } from "../lib/logins-availability";
import { ListEmptyState } from "./ListEmptyState";

/**
 * Website logins on the Secrets page (docs/plans/website-credentials.md §4.8). Metadata only: the
 * password is typed into the firewall's own page, which Add and Replace open in a new tab. Changing
 * who may use a login and where goes through the firewall, with a code when it widens.
 */

type Agent = { id: string; name: string | null };
export type LoginsDemo = { logins: LoginMetadata[]; agents: Agent[]; error?: string; needsUpdate?: boolean; onePassword?: OnePasswordStatus | null; loading?: boolean };

function when(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "Never" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function LoginsSection({ demo }: { demo?: LoginsDemo }) {
  const [logins, setLogins] = useState(demo?.logins ?? ([] as LoginMetadata[]));
  const [agents, setAgents] = useState(demo?.agents ?? ([] as Agent[]));
  const [onePassword, setOnePassword] = useState<OnePasswordStatus | null>(demo?.onePassword ?? null);
  const [loading, setLoading] = useState(!demo || !!demo.loading);
  const [error, setError] = useState(demo?.error ?? "");
  // The firewall is online but older than website logins: say so, with the way to update it.
  const [needsUpdate, setNeedsUpdate] = useState(demo?.needsUpdate ?? false);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<LoginMetadata | null>(null);
  const [pending, setPending] = useState<{ changeId: string; status: string; sentVia?: string | null } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (demo) return;
    setLoading(true);
    setError("");
    setNeedsUpdate(false);
    try {
      const [snapshot, available] = await Promise.all([orpc.logins.list(), orpc.logins.agents()]);
      setLogins(snapshot.logins);
      setOnePassword(snapshot.onePassword);
      setAgents(available);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "PRECONDITION_FAILED") setNeedsUpdate(true);
      else setError(e instanceof Error && e.message ? e.message : LOGINS_DID_NOT_ANSWER);
    } finally {
      setLoading(false);
    }
  }, [demo]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function settle(changeId: string, originalId?: string) {
    for (let i = 0; i < 90; i++) {
      const result = await orpc.logins.status({ changeId });
      if (["queued", "sent"].includes(result.status)) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (result.status === "awaiting_code") {
        // A container firewall on this console's Docker answered its code: confirm with it now.
        const auto = containerCode(result.sentVia);
        // A container firewall's change is never shown with its code. Once it was tried here and is
        // still waiting, it ends with an error rather than as a code form.
        if (auto && originalId) {
          setPending(null);
          throw new Error("Your firewall didn’t apply this change. Try again.");
        }
        if (auto) {
          setPending({ changeId, status: CONTAINER_SENT_VIA, sentVia: CONTAINER_SENT_VIA });
          // Its own failure clears the panel: the change waits on the firewall until it expires, and
          // a new change can be started at once.
          const confirmed = await orpc.logins.confirm({ changeId, code: auto }).catch((error: unknown) => {
            setPending(null);
            throw new Error("Your firewall didn’t apply this change. Try again.", { cause: error });
          });
          return settle(confirmed.changeId, changeId);
        }
        setPending({ changeId, status: result.status, sentVia: result.sentVia });
        return;
      }
      if (result.status === "invalid" && originalId && result.attemptsLeft) {
        setPending({ changeId: originalId, status: "awaiting_code" });
        throw new Error(`Incorrect code. ${result.attemptsLeft} attempts left.`);
      }
      setPending(null);
      if (!result.ok) throw new Error(result.message ?? "This change expired or couldn’t be applied. Try again.");
      if (result.snapshot) {
        setLogins(result.snapshot.logins);
        setOnePassword(result.snapshot.onePassword);
      }
      setNotice(result.status === "cancelled" ? "Change cancelled." : "Saved on your firewall.");
      return;
    }
    setPending(null);
    throw new Error("Your firewall didn’t finish this change. Refresh to see whether the change went through.");
  }

  async function change(input: LoginChange) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (demo) {
        setEditing(null);
        setPending({ changeId: "demo", status: "awaiting_code", sentVia: "Telegram" });
        return;
      }
      const result = await orpc.logins.change(input);
      setEditing(null);
      setPending({ ...result, status: "queued" });
      await settle(result.changeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save this change.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(cancel = false) {
    if (!pending) return;
    setBusy(true);
    setError("");
    const entered = code;
    setCode("");
    try {
      if (demo) {
        setPending(null);
        setNotice(cancel ? "Change cancelled." : "Saved on your firewall.");
        return;
      }
      const result = cancel ? await orpc.logins.cancel({ changeId: pending.changeId }) : await orpc.logins.confirm({ changeId: pending.changeId, code: entered });
      await settle(result.changeId, pending.changeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t confirm this change.");
    } finally {
      setBusy(false);
    }
  }

  async function onePasswordDo(action: "sync" | "disconnect") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (demo) return;
      const result = await orpc.logins.onePassword({ action });
      setPending({ ...result, status: "queued" });
      await settle(result.changeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t reach your firewall. Check that it is running, then try again.");
    } finally {
      setBusy(false);
    }
  }

  const openPage = (loginId?: string) => {
    if (demo) return;
    setNotice(loginId ? "Change the login in the new tab, then refresh here." : "Add the login in the new tab, then refresh here.");
    void openInNewTab(() => orpc.logins.open({ loginId }), "Couldn’t open your firewall’s logins page");
  };

  const agentNames = (ids: string[]) => ids.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(", ") || "No agents";

  return (
    <section className="mt-12" aria-labelledby="logins-heading">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="logins-heading" className="text-lg font-semibold">
            Website logins <span className="ml-2 text-sm font-normal text-muted-foreground">{logins.length}</span>
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Usernames and passwords your agents use to sign in to websites. You type each password on a page on your firewall, and it stays there. Agents see only a stand-in, which the firewall replaces with the real password on the sites you list.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" aria-label="Refresh logins" disabled={loading || busy} onClick={() => void refresh()}>
            <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          <Button disabled={busy || !!pending || needsUpdate} onClick={() => openPage()}>
            <Plus className="mr-2 size-4" />
            Add login
            <ExternalLink className="ml-2 size-3.5 opacity-70" />
          </Button>
        </div>
      </div>
      {needsUpdate && (
        <p role="alert" data-testid="logins-needs-update" className="mb-4 rounded-lg border p-4 text-sm">
          {LOGINS_NEED_UPDATE}{" "}
          <Link href="/dashboard/firewall" className="font-medium underline">
            Update
          </Link>
        </p>
      )}
      {error && (
        <p role="alert" className="mb-4 rounded-lg border border-destructive/30 p-4 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {pending && (
        <div className="mb-6 rounded-xl border p-5">
          <p className="font-medium">
            {pending.status === "awaiting_code" ? "Confirm where this login may be used" : pending.status === CONTAINER_SENT_VIA ? "No code needed" : "Waiting for your firewall"}
          </p>
          {pending.status === "awaiting_code" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void confirm();
              }}
              className="mt-3 flex flex-wrap items-end gap-3"
            >
              <div>
                <Label htmlFor="login-code">6-digit code{sentViaWithoutCode(pending.sentVia) ? ` via ${sentViaWithoutCode(pending.sentVia)}` : ""}</Label>
                <Input
                  id="login-code"
                  className="mt-2 w-44 font-mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  pattern="[0-9]{6}"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  required
                />
              </div>
              <Button type="submit" disabled={busy || code.length !== 6}>
                Confirm change
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => void confirm(true)}>
                Cancel change
              </Button>
              <p className="w-full text-sm text-muted-foreground">Check the sites and agents in the message before confirming. The code expires in 10 minutes.</p>
            </form>
          ) : pending.status === CONTAINER_SENT_VIA ? (
            <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" data-testid="logins-container">
              <Loader2 className="size-4 shrink-0 animate-spin" />
              {CONTAINER_NO_CODE}
            </p>
          ) : (
            <Loader2 className="mt-3 size-4 animate-spin" />
          )}
        </div>
      )}
      {onePassword && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border p-4 text-sm">
          <div className="min-w-0">
            <p className="font-medium">1Password connected</p>
            <p className="mt-1 break-words text-muted-foreground">
              {onePassword.vaults.map((v) => v.name).join(", ")} · {onePassword.items} login{onePassword.items === 1 ? "" : "s"} for {agentNames(onePassword.vmIds)} · last synced {when(onePassword.lastSyncAt)}
            </p>
            {onePassword.lastError && <p className="mt-1 text-destructive">{onePassword.lastError}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy || !!pending} onClick={() => void onePasswordDo("sync")}>
              Sync now
            </Button>
            <Button size="sm" variant="ghost" className="text-destructive" disabled={busy || !!pending} onClick={() => void onePasswordDo("disconnect")}>
              Disconnect
            </Button>
          </div>
        </div>
      )}
      {needsUpdate && !loading ? null : !logins.length ? (
        <ListEmptyState icon={Globe} title="No website logins yet" loading={loading}>
          Add one here, or ask an agent to sign in to a site. The agent can send you a link to add the login yourself, so the password never goes through the chat.
        </ListEmptyState>
      ) : (
        <div className="space-y-3">
          {logins.map((l) => (
            <article key={l.id} className="min-w-0 rounded-xl border bg-card p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <h3 className="break-words text-sm font-semibold">{l.name}</h3>
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {l.kind === "session" ? "Signed in by a person in the agent’s browser" : l.username || "No username"}
                    {l.totp && <span className="ml-2 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px]">Two-step codes</span>}
                    {l.source === "1password" && <span className="ml-2 whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px]">1Password</span>}
                    {l.needsSignInPage && (
                      <span
                        className="ml-2 whitespace-nowrap rounded border border-destructive/40 px-1.5 py-0.5 text-[11px] text-destructive"
                        title="Agents can’t use this login until it has a sign-in page. Your firewall puts the password only into that page’s sign-in request. Press Add sign-in page to add one."
                        data-testid={`login-needs-page-${l.id}`}
                      >
                        Needs a sign-in page
                      </span>
                    )}
                    {l.mode === "type" && <span className="ml-2 whitespace-nowrap rounded border border-amber-500/40 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-400">Typed into the page</span>}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {l.source === "1password" ? (
                    <>
                      <span className="self-center text-xs text-muted-foreground">Change it in 1Password</span>
                      {/* The sign-in page, the kind and the extra addresses are kept on the firewall, not in 1Password. */}
                      <Button size="sm" variant="outline" disabled={busy || !!pending} onClick={() => openPage(l.id)}>
                        Sign-in settings
                      </Button>
                    </>
                  ) : l.kind === "session" ? (
                    <Button size="sm" variant="outline" className="text-destructive" disabled={busy || !!pending} onClick={() => void change({ action: "delete", id: l.id })}>
                      Sign out and delete
                    </Button>
                  ) : (
                    <>
                      <Button size="sm" variant="outline" disabled={busy || !!pending} onClick={() => setEditing(l)}>
                        Edit access
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy || !!pending} onClick={() => openPage(l.id)}>
                        {l.needsSignInPage ? "Add sign-in page" : "Replace password"}
                      </Button>
                      <Button size="sm" variant="ghost" className="text-destructive" disabled={busy || !!pending} onClick={() => void change({ action: "delete", id: l.id })}>
                        Delete login
                      </Button>
                    </>
                  )}
                </div>
              </div>
              <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">Sites</dt>
                  <dd className="break-all font-mono text-xs leading-6">{l.sites.join(", ")}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">Agents</dt>
                  <dd className="break-words text-xs leading-6">{agentNames(l.vmIds)}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">Last used</dt>
                  <dd className="text-xs leading-6">{when(l.lastUsedAt)}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open && !busy) setEditing(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Edit access</DialogTitle>
            <DialogDescription>Adding a site or an agent needs a confirmation code. Removing one doesn’t.</DialogDescription>
          </DialogHeader>
          {editing && <AccessForm key={editing.id} login={editing} agents={agents} busy={busy} submit={change} />}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function AccessForm({ login, agents, busy, submit }: { login: LoginMetadata; agents: Agent[]; busy: boolean; submit: (input: LoginChange) => Promise<void> }) {
  const [name, setName] = useState(login.name);
  const [sites, setSites] = useState(login.sites.join(", "));
  const [vmIds, setVmIds] = useState(login.vmIds);
  const [mode, setMode] = useState(login.mode);
  const [error, setError] = useState("");
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        const parsed = loginChange.safeParse({ action: "update", id: login.id, name, sites: sites.split(/[\s,]+/).filter(Boolean), vmIds, mode });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? "Check your input.");
          return;
        }
        setError("");
        void submit(parsed.data);
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="login-name">Name</Label>
        <Input id="login-name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} required />
      </div>
      <div className="space-y-2">
        <Label htmlFor="login-sites">Sites</Label>
        <Input id="login-sites" className="font-mono" value={sites} onChange={(e) => setSites(e.target.value)} placeholder="github.com, *.example.com" required />
        <p className="text-xs text-muted-foreground">Separate sites with commas. *.example.com covers subdomains, not example.com itself.</p>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Agents that may use it</legend>
        {agents.map((a) => (
          <label key={a.id} className="flex items-start gap-2 break-all text-sm">
            <input className="mt-1" type="checkbox" checked={vmIds.includes(a.id)} onChange={(e) => setVmIds(e.target.checked ? [...vmIds, a.id] : vmIds.filter((id) => id !== a.id))} />
            {a.name ?? a.id}
          </label>
        ))}
        {!agents.length && <p className="text-xs text-muted-foreground">No agents yet.</p>}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">How the agent signs in</legend>
        <label className="flex items-start gap-2 text-sm">
          <input className="mt-1" type="radio" name="login-mode" checked={mode === "swap"} onChange={() => setMode("swap")} />
          <span>
            Standard (recommended)
            <span className="block text-xs text-muted-foreground">The agent types a stand-in; your firewall puts the password into the sign-in request.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input className="mt-1" type="radio" name="login-mode" checked={mode === "type"} onChange={() => setMode("type")} />
          <span>
            Typed into the page
            <span className="block text-xs text-muted-foreground">For sites that scramble the password in the page. Less safe: once it is typed, the agent could read it from the page. Needs a confirmation code.</span>
          </span>
        </label>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button className="w-full" type="submit" disabled={busy}>
        {busy ? "Sending…" : "Save change"}
      </Button>
    </form>
  );
}
