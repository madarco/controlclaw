"use client";
import { NativeSelect } from "@/components/ui/native-select";
import { useEffect, useState } from "react";
import { Mail, ShieldCheck, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { EMAIL_RULES_HREF, EmailRulesLink } from "@/app/(email)/components/EmailRulesLink";
import type { AgentMailView } from "../lib/agentmail.server";
import {
  agentmailError,
  agentmailSlug,
  type AgentMailInput,
} from "../lib/agentmail.schema";
/** Who the firewall lets write to an inbox, from its email rules. `*`: a whole domain is listed. */
function sendersSummary(senders: string[]): string {
  if (senders.length === 1 && senders[0] === "*") return "Allowed senders include whole domains. See Security rules.";
  return senders.length ? `Allowed senders: ${senders.join(", ")}` : "Nobody can email this inbox yet.";
}
const selectClass =
  "h-9 w-full rounded-md border border-line bg-surface px-3 text-sm text-ink";
export function AgentMailPanel({
  initial,
  selectedVmId,
  live = true,
}: {
  initial: AgentMailView;
  selectedVmId?: string;
  live?: boolean;
}) {
  const [view, setView] = useState(initial),
    [working, setWorking] = useState(false),
    [error, setError] = useState<string | null>(null);
  const [vmId, setVmId] = useState(selectedVmId ?? initial.agents[0]?.id ?? "");
  const [username, setUsername] = useState(
    agentmailSlug(
      initial.agents.find((a) => a.id === vmId)?.name ?? "my-agent",
    ),
  );
  const [email, setEmail] = useState(
      initial.account?.humanEmail ?? initial.ownerEmail,
    ),
    [code, setCode] = useState(""),
    [key, setKey] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null),
    [confirmAddress, setConfirmAddress] = useState("");
  const queued =
    view.change?.status === "queued" &&
    Date.now() - new Date(view.change.createdAt).getTime() < 180_000;
  const busy = working || queued;
  useEffect(() => {
    if (!live) return;
    let active = true;
    const timer = setInterval(() => {
      void orpc.agentmail
        .get()
        .then((v) => {
          if (active) setView(v);
        })
        .catch(() => {
          if (active)
            setError("Couldn’t refresh AgentMail. Check your connection, then reload the page.");
        });
    }, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [live]);
  async function run(input: AgentMailInput) {
    if (!live) {
      if (input.action === "senders")
        setView((v) => ({
          ...v,
          inboxes: v.inboxes.map((i) =>
            i.address === input.inboxId
              ? { ...i, allowedSenders: input.allowedSenders }
              : i,
          ),
        }));
      return true;
    }
    setWorking(true);
    setError(null);
    try {
      await orpc.agentmail.change(input);
      setKey("");
      setCode("");
      setView(await orpc.agentmail.get());
      return true;
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn’t send this change. Try again.",
      );
      return false;
    } finally {
      setWorking(false);
    }
  }
  const account = view.account,
    claimed = account?.status === "active",
    waiting = account?.status === "awaiting_claim";
  const available = view.agents.filter(
    (a) => !view.inboxes.some((i) => i.vmId === a.id),
  );
  const canCreate = !account?.agentmailOrgId || claimed;
  const message =
    error ??
    (view.change?.status === "failed"
      ? agentmailError(view.change.errorCode)
      : null);
  return (
    <div className="space-y-5" data-testid="agentmail-panel">
      {!view.supported && (
        <p className="rounded-lg border border-line bg-surface p-4 text-sm text-ink-2">
          Create an agent and update your firewall to enable AgentMail.
        </p>
      )}
      {message && (
        <p
          role="alert"
          className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          {message}
        </p>
      )}
      {busy && (
        <p role="status" className="text-sm text-ink-2">
          Your firewall is applying the change…
        </p>
      )}
      {account?.status === "signup_uncertain" && (
        <p role="alert" className="text-sm text-ink-2">
          {agentmailError("signup_uncertain")}
        </p>
      )}
      {waiting && (
        <section className="rounded-xl border border-brand-border bg-brand-soft p-5">
          <h2 className="text-base font-semibold text-ink">
            Claim your AgentMail account
          </h2>
          <p className="mt-2 text-sm text-ink-2">
            AgentMail sent a code to {account.humanEmail}. Enter it to enable
            receiving mail and creating inboxes.
          </p>
          <form
            className="mt-4 flex max-w-sm flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run({ action: "claim", otpCode: code });
            }}
          >
            <label
              htmlFor="mail-code"
              className="w-full text-xs font-medium text-ink"
            >
              AgentMail code
            </label>
            <Input
              id="mail-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{4,10}"
              required
              className="min-w-0 flex-1"
            />
            <Button disabled={busy}>Claim account</Button>
          </form>
          <p className="mt-4 text-xs text-ink-2">
            You can also sign up at{" "}
            <a
              href="https://console.agentmail.to"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              console.agentmail.to
            </a>{" "}
            with that email to claim the account.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            disabled={busy}
            onClick={() => void run({ action: "check" })}
          >
            Check again
          </Button>
        </section>
      )}
      {(available.length > 0 || view.inboxes.length === 0) && (
        <section className="rounded-xl border border-line bg-surface p-5">
          <div className="flex items-center gap-2">
            <Mail size={18} className="text-brand-ink" />
            <h2 className="text-base font-semibold text-ink">
              Give this agent an email
            </h2>
          </div>
          <p className="mt-2 text-sm text-ink-2">
            Choose its address. Each agent gets one inbox. New inboxes accept
            mail from the owner email and your signed-in email. You can edit
            allowed senders for each inbox below.
          </p>
          <form
            className="mt-5 grid gap-4 sm:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                claimed
                  ? { action: "create", vmId, username }
                  : { action: "signup", vmId, username, humanEmail: email },
              );
            }}
          >
            <label className="space-y-1.5 text-xs font-medium text-ink">
              Agent
              <NativeSelect
                aria-label="Agent"
                className={selectClass}
                value={vmId}
                onChange={(e) => {
                  setVmId(e.target.value);
                  setUsername(
                    agentmailSlug(
                      view.agents.find((a) => a.id === e.target.value)?.name ??
                        "my-agent",
                    ),
                  );
                }}
                required
              >
                <option value="">Choose an agent</option>
                {available.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
            <label className="space-y-1.5 text-xs font-medium text-ink">
              Email username
              <div className="flex items-center gap-2">
                <Input
                  aria-label="Email username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  pattern="[a-z0-9][a-z0-9-]{1,62}"
                  maxLength={63}
                  required
                />
                <span className="shrink-0 text-xs text-ink-2">
                  @agentmail.to
                </span>
              </div>
            </label>
            {!account?.agentmailOrgId && (
              <label className="space-y-1.5 text-xs font-medium text-ink sm:col-span-2">
                Owner email
                <Input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
                <span className="block font-normal text-ink-2">
                  Use an address you can read. AgentMail sends the claim code
                  here, and this address can email your agents.
                </span>
              </label>
            )}
            <div className="sm:col-span-2">
              <Button
                disabled={
                  busy ||
                  !view.supported ||
                  !canCreate ||
                  !available.some((a) => a.id === vmId)
                }
              >
                Give this agent an email
              </Button>
            </div>
          </form>
        </section>
      )}
      {view.inboxes.length > 0 && (
        <section className="rounded-xl border border-line bg-surface p-5">
          <h2 className="text-base font-semibold text-ink">Your inboxes</h2>
          <p className="mt-1 text-xs text-ink-2">
            Removing an agent keeps its mail. Unassign an inbox to move it to
            another agent.
          </p>
          <EmailRulesLink className="mt-1" />
          <ul className="mt-3 divide-y divide-line">
            {view.inboxes.map((i) => (
              <li
                key={i.address}
                className="flex flex-wrap items-center gap-3 py-4"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-all text-sm font-medium text-ink">
                    {i.address}
                  </p>
                  <p className="mt-1 text-xs text-ink-2">
                    {view.agents.find((a) => a.id === i.vmId)?.name ??
                      "Unassigned"}{" "}
                    · {i.status.replaceAll("_", " ")}
                  </p>
                  <p className="mt-1 break-all text-xs text-ink-2">
                    {sendersSummary(
                      i.allowedSenders ??
                        (account?.humanEmail ? [account.humanEmail] : []),
                    )}
                  </p>
                </div>
                <div className="flex w-full flex-wrap gap-2 sm:w-auto">
                  {/* Senders moved to Security rules, where adding one needs a code. */}
                  <Button size="sm" variant="outline" asChild>
                    <Link href={EMAIL_RULES_HREF}>Who can email</Link>
                  </Button>
                  {i.vmId ? (
                    <>
                      {i.status !== "active" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run({ action: "push", vmId: i.vmId! })
                          }
                        >
                          Retry setup
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void run({ action: "forget", vmId: i.vmId! })
                        }
                      >
                        Unassign
                      </Button>
                    </>
                  ) : (
                    <NativeSelect
                      className={`${selectClass} sm:w-44`}
                      aria-label={`Assign ${i.address}`}
                      value=""
                      disabled={busy || !claimed}
                      onChange={(e) => {
                        if (e.target.value)
                          void run({
                            action: "attach",
                            vmId: e.target.value,
                            inboxId: i.address,
                          });
                      }}
                    >
                      <option value="">Assign to agent</option>
                      {available.map((a) => (
                        <option value={a.id} key={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </NativeSelect>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setDeleting(i.address);
                      setConfirmAddress("");
                    }}
                  >
                    Delete inbox
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <details
        className="rounded-xl border border-line bg-surface p-5"
        open={view.change?.errorCode === "user_exists" || undefined}
      >
        <summary className="cursor-pointer text-sm font-semibold text-ink">
          Use an existing AgentMail account
        </summary>
        <p className="mt-3 text-sm text-ink-2">
          Paste a key from the AgentMail console. Your firewall checks which
          inboxes it can access, then you can choose one above. One AgentMail
          organization can be connected here.
        </p>
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run({ action: "import", apiKey: key, humanEmail: email });
          }}
        >
          <label className="block space-y-1 text-xs font-medium text-ink">
            Owner email
            <Input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-ink">
            AgentMail API key
            <Input
              type="password"
              required
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="am_…"
            />
          </label>
          <Button variant="outline" disabled={busy || !view.supported}>
            Find inboxes
          </Button>
        </form>
      </details>
      <div className="flex flex-wrap items-start justify-between gap-4 text-xs text-ink-2">
        <p className="flex max-w-lg items-start gap-2">
          <ShieldCheck size={16} className="shrink-0" />
          Your firewall stores the API keys. Each agent receives a placeholder
          that works only for its own inbox through your firewall.
        </p>
        <a
          href="https://console.agentmail.to"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 underline"
        >
          Limits and upgrades <ArrowUpRight size={13} />
        </a>
      </div>
      {account && (
        <div className="text-xs text-ink-2">
          {Object.entries(account.limits).map(([label, value]) => (
            <span className="mr-4" key={label}>
              {label.replaceAll("_", " ")}: {value}
            </span>
          ))}
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void run({ action: "read" })}
          >
            Refresh account
          </Button>
        </div>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
        >
          <DialogContent>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void run({
                  action: "delete",
                  inboxId: deleting,
                  confirmAddress,
                });
                setDeleting(null);
              }}
            >
              <DialogTitle>Delete this inbox and its mail?</DialogTitle>
              <DialogDescription className="break-words">
                This permanently deletes {deleting} and every message in it.
                Type the full address to confirm.
              </DialogDescription>
              <Input
                aria-label="Confirm inbox address"
                autoFocus
                value={confirmAddress}
                onChange={(e) => setConfirmAddress(e.target.value)}
              />
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDeleting(null)}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  disabled={confirmAddress !== deleting || busy}
                >
                  Delete inbox
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
