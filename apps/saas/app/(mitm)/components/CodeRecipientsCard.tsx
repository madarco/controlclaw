"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { KeyRound, Loader2, Plus, ShieldAlert, UserMinus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { orpc } from "@/lib/orpc.client";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useChannelChange } from "@/app/(channels)/components/useChannelChange";
import { channelName, type CodeRecipientView, type CodeRecipientsView } from "@/app/(channels)/lib/channels.schema";

/**
 * "Who gets confirmation codes" on the Firewall page (T-83).
 *
 * The one place an organization can see — and fix — who is able to confirm a firewall change. A
 * confirmation code only ever goes to somebody on the top list, so an empty top list means nothing
 * that needs confirming can be done at all: no firewall update, no support access, no Google
 * account. That state is reachable without anybody doing anything wrong, which is why it needed a
 * page of its own: the owner hands the pairing code to the assistant in chat, the assistant runs
 * OpenClaw's approve itself, and the person ends up able to talk to the agent while the firewall
 * still has nobody to send a code to — with nothing left in the Inbound queue to approve.
 *
 * The bottom list is what the agents say OpenClaw will talk to. It is a suggestion and is drawn as
 * one: an agent box is untrusted, so a compromised agent could put an attacker there, and each one
 * has to be added deliberately. Adding is itself a firewall change under the normal consent rule —
 * a code to somebody who already gets them, or, when there is nobody at all, applied on trust the
 * first time.
 */

function senderName(r: CodeRecipientView): string {
  return r.senderLabel ?? r.senderId;
}

/** "Telegram @atlas_example_bot", the connection a sender actually talks to. */
function onWhat(r: CodeRecipientView): string {
  const name = channelName(r.type);
  return r.connectionLabel ? `${name} ${r.connectionLabel}` : name;
}

function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function PersonRow({
  person,
  right,
  muted,
}: {
  person: CodeRecipientView;
  right: React.ReactNode;
  muted?: boolean;
}) {
  const added = when(person.at);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-semibold text-ink">{senderName(person)}</div>
        <div className="mt-0.5 text-[12.5px] text-ink-2">
          {/* The id is always shown: OpenClaw often has no name for somebody approved a while ago,
              and it is the only thing that identifies them for certain either way. */}
          {onWhat(person)}
          {person.senderLabel ? ` · ${person.senderId}` : ""}
          {person.agentName ? ` · on ${person.agentName}` : ""}
          {added ? (muted ? ` · allowed ${added}` : ` · since ${added}`) : ""}
        </div>
      </div>
      <div className="shrink-0">{right}</div>
    </div>
  );
}

export function CodeRecipientsCard({ initial, live = true }: { initial: CodeRecipientsView; live?: boolean }) {
  const [view, setView] = useState(initial);
  const [adding, setAdding] = useState<string | null>(null);
  const [removing, setRemoving] = useState<CodeRecipientView | null>(null);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.channels.codeRecipients());
    } catch (err) {
      console.error("channels.codeRecipients failed", err);
    }
  }, [live]);

  const change = useChannelChange({ live, initial: view.pending, onSettled: () => refresh() });

  // The firewall reports this on its heartbeat, so the lists move on their own: a person who pairs
  // with the agent shows up here without anybody reloading the page.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(t);
  }, [live, refresh]);

  // A change this tab did not start — begun from another tab, or from a `start` whose answer was
  // lost. The hook only seeds `tracking` from its initial value, so without this the code dialog
  // never opens for it and the Add and Remove buttons sit enabled on a change that can only answer
  // CONFLICT. Same pattern as the firewall update card.
  useEffect(() => {
    if (!live || !view.pending || change.tracking) return;
    change.setTracking(view.pending);
  }, [live, view.pending?.id, change.tracking]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = async (person: CodeRecipientView) => {
    setAdding(person.senderId);
    try {
      await change.start(
        () => orpc.channels.addCodeRecipient({ connectionId: person.connectionId, senderId: person.senderId, label: person.senderLabel ?? undefined }),
        "Asking your firewall…",
      );
    } finally {
      setAdding(null);
    }
  };

  const remove = async (person: CodeRecipientView) => {
    setRemoving(null);
    await change.start(
      () => orpc.channels.removeCodeRecipient({ connectionId: person.connectionId, senderId: person.senderId, label: person.senderLabel ?? undefined }),
      "Asking your firewall…",
    );
  };

  const codeChange = change.tracking?.status === "awaiting_code" ? change.tracking : null;
  // No proxy box yet, or agents that were never put behind one. There is nothing to confirm changes
  // to, so "nobody can confirm a change" would read as a fault where there is none.
  const noFirewall = view.firewall.state === "none" || view.firewall.state === "inactive";
  // One change at a time for the whole organization. Something started elsewhere holds the slot, so
  // pressing Add or Remove could only be refused — say so instead of offering it.
  const blocked = view.busyElsewhere || change.state.busy;
  const approved = view.approved;
  const allowed = view.allowed;
  const canManage = view.canManage;
  // Removing the last one puts the organization back to trust-on-first-use: the next change that
  // would need a code applies without one. Worth saying out loud before it happens.
  const lastOne = !!removing && approved.length === 1;

  return (
    <Sec
      id="code-recipients"
      icon={KeyRound}
      title="Who gets confirmation codes"
      sub="Choose who receives confirmation codes. Before any critical change, ControlClaw sends a code to these people in a direct chat."
      data-testid="code-recipients"
    >
      <Card className="overflow-hidden">
        {approved.length === 0 && noFirewall ? (
          <div className="flex items-start gap-3 px-4 py-4 text-[13px]" data-testid="code-recipients-no-firewall">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-ink-2" />
            <div>
              <div className="font-semibold text-ink">There is no firewall to confirm changes to yet.</div>
              <div className="mt-1 text-ink-2">
                {view.firewall.state === "none"
                  ? "Your first agent comes with one. This list fills in once you have connected a channel and approved somebody on it."
                  : "Your agents were created without a proxy, so there is nothing here to protect. An agent created now comes with one."}
              </div>
            </div>
          </div>
        ) : approved.length === 0 ? (
          <div className="flex items-start gap-3 px-4 py-4 text-[13px]" data-testid="code-recipients-empty">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-block-fg" />
            <div>
              <div className="font-semibold text-ink">Nobody can confirm a change right now.</div>
              <div className="mt-1 text-ink-2">
                Letting support in, connecting a Google account and changing your AI keys all need a code. There is nobody to send one to. Until
                somebody is added, your firewall updates itself without a code. {/* The way out, in the order a person would try it. */}
                {allowed === null
                  ? "Your firewall hasn’t read who your agents allowed yet. Give it a minute, or connect a channel and approve somebody on the Inbound page."
                  : allowed.length > 0
                    ? `${allowed.length} ${allowed.length === 1 ? "person" : "people"} your agent already talks to can be added below.`
                    : "Connect a channel on the Inbound page and approve yourself there."}
              </div>
              {!view.reported ? (
                <div className="mt-1.5 text-[12.5px] text-ink-2">
                  Your firewall hasn’t reported this yet. A firewall built before this page existed needs updating before it can.
                </div>
              ) : null}
              <div className="mt-2">
                <Link href="/dashboard/inbound" className="text-[12.5px] font-semibold text-ink hover:underline">
                  Go to Inbound
                </Link>
              </div>
            </div>
          </div>
        ) : (
          approved.map((p) => (
            <PersonRow
              key={`${p.connectionId}:${p.senderId}`}
              person={p}
              right={
                canManage ? (
                  <Button variant="ghost" size="sm" onClick={() => setRemoving(p)} disabled={blocked} data-testid="code-recipient-remove">
                    <UserMinus className="h-3.5 w-3.5" />
                    Remove
                  </Button>
                ) : null
              }
            />
          ))
        )}
      </Card>

      {/* The agents' own list. Shown whenever there is something in it — including when somebody is
          already approved, since a household usually wants everyone in it, not just the first. */}
      {allowed && allowed.length > 0 ? (
        <div className="mt-4" data-testid="code-recipients-allowed">
          <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-ink">
            <Users className="h-4 w-4" />
            Allowed by the agent, not confirmed by you
          </div>
          <div className="mb-2.5 text-[12.5px] text-ink-2">
            Your agent already talks to these people. It approved them itself, for example after somebody gave it a pairing code in chat. That doesn’t
            let them confirm a change, because your firewall doesn’t trust the agent’s list. Add anyone who should also get the codes.
          </div>
          <Card className="overflow-hidden">
            {allowed.map((p) => (
              <PersonRow
                key={`${p.connectionId}:${p.senderId}`}
                person={p}
                muted
                right={
                  canManage ? (
                    <Button variant="outline" size="sm" onClick={() => void add(p)} disabled={blocked} data-testid="code-recipient-add">
                      {adding === p.senderId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      Add
                    </Button>
                  ) : null
                }
              />
            ))}
          </Card>
        </div>
      ) : null}

      {view.allowedError ? (
        <div className="mt-3 text-[12.5px] text-ink-2" data-testid="code-recipients-allowed-error">
          {view.allowedError.busy
            ? "Couldn’t read who your agent allowed because it was busy. This page tries again soon."
            : view.allowedError.message}
        </div>
      ) : null}

      {view.busyElsewhere ? (
        <div className="mt-3 text-[12.5px] text-ink-2" data-testid="code-recipients-busy">
          Another change to your channels is waiting to finish. You can change this list once it finishes.
        </div>
      ) : null}

      {change.state.error ? (
        <div className="mt-3 text-[12.5px] text-block-fg" data-testid="code-recipients-error">
          {change.state.error}
        </div>
      ) : change.state.note ? (
        <div className="mt-3 text-[12.5px] text-ink-2">{change.state.note}</div>
      ) : null}

      <ConfirmCodeDialog
        change={codeChange}
        state={change.state}
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
        sender="Your firewall, through one of your agents,"
      />

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop sending codes to {removing ? senderName(removing) : ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing ? `${senderName(removing)} keeps talking to your agent. This only stops the confirmation codes.` : ""}
              {lastOne
                ? " They are the last person who gets them, so the next change that needs a code will apply without one. To prevent that, add somebody else first."
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep them</AlertDialogCancel>
            <AlertDialogAction onClick={() => removing && void remove(removing)} data-testid="code-recipient-remove-confirm">
              Stop the codes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sec>
  );
}
