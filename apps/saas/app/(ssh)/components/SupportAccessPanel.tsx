"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useState } from "react";
import { Loader2, ShieldAlert, TerminalSquare } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useSshGrant } from "./useSshGrant";
import { sshHoursText, type SshAccessView } from "../lib/ssh.schema";
import { isNoRecipients, showCodeRecipients } from "@/app/(mitm)/lib/no-recipients";

/**
 * "Let ControlClaw support in" — the customer's side of rescue shell access
 * (`docs/features/shell-access.md`).
 *
 * One component for both pages, because it is one decision with one difference: what a session
 * can see. On an agent box it is that machine and whatever the agent is signed in to; on the
 * firewall box it is every channel token, every model key and the certificate authority the
 * agents trust. The copy says which, and it says it before the button, not after.
 *
 * **It says "full root", in those words, on both.** Since T-70 a grant is unrestricted root for
 * the length of the window on either box (`rust/bins/vm-agent/src/boxside/ssh.rs`). The old copy described
 * a narrower session — "scoped sudo", "cannot become root" — and that was never the thing that
 * protected anybody: a session that can read a box can read its secrets whatever its privileges.
 * Saying it plainly is the point. What limits this is the window, the code and the record, and
 * those are what the rest of this panel is about.
 *
 * There is deliberately no first-use shortcut here and the panel says so up front: an
 * organisation with nobody approved on a channel is told to go and approve somebody rather than
 * being offered a button that will refuse.
 */

const HOUR_LABEL: Record<number, string> = { 1: "1 hour", 3: "3 hours", 24: "24 hours", 48: "2 days", 72: "3 days" };

function fmt(iso: string | null): string {
  if (!iso) return "—";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="text-[11.5px] uppercase tracking-[0.04em] text-ink-2">{label}</span>
      <span className="text-[13px] text-ink">{value}</span>
    </div>
  );
}

export interface SupportAccessPanelProps {
  initial: SshAccessView;
  /** Demo pages pass false so nothing calls the RPC. */
  live?: boolean;
}

export function SupportAccessPanel({ initial, live = true }: SupportAccessPanelProps) {
  const [view, setView] = useState(initial);
  const [hours, setHours] = useState(initial.defaultHours);
  const [note, setNote] = useState("");
  const [closing, setClosing] = useState(false);

  const reload = useCallback(() => {
    if (!live) return;
    return orpc.ssh
      .get({ vmId: initial.vmId })
      .then(setView)
      .catch((error: Error) => console.error("ssh.get failed", error));
  }, [live, initial.vmId]);

  const change = useSshGrant({ vmId: initial.vmId, live, initial: null, onSettled: reload });

  // While a grant is open the page keeps its own clock rather than polling: nothing changes on
  // the server until the deadline, and at the deadline the read settles the row itself.
  const open = view.active?.status === "open" ? view.active : null;
  useEffect(() => {
    if (!open?.endsAt || !live) return;
    const ms = new Date(open.endsAt).getTime() - Date.now();
    if (ms <= 0) {
      reload();
      return;
    }
    const t = setTimeout(reload, Math.min(ms + 1000, 5 * 60_000));
    return () => clearTimeout(t);
  }, [open?.endsAt, live, reload]);

  const pending = change.tracking ?? (view.active && view.active.status !== "open" ? view.active : null);

  const onFirewall = view.boxKind === "firewall";
  const whatItSees = onFirewall
    ? "For the length of the window, ControlClaw support has full root on your firewall. That box stores your channel tokens, your model provider keys and the certificate authority all your agents trust. A session there can read every one of them. Granting this is the same as giving support those secrets."
    : `For the length of the window, ControlClaw support has full root on ${view.boxName}. They can read and change everything on that machine, including whatever that agent is signed in to in its browser.`;

  const start = () => {
    void change.start(
      // The hook speaks `changeId`; the RPC calls it `grantId`, because a grant outlives the
      // round trip that made it. One rename, here, rather than in the router.
      () => orpc.ssh.start({ vmId: initial.vmId, hours, note: note.trim() }).then((r) => ({ changeId: r.grantId })),
      "Asking your firewall to send you a code…",
      { summary: `Let ControlClaw support open a shell on ${view.boxName} for ${sshHoursText(hours)}`, windowHours: hours, note: note.trim() },
    );
  };

  const closeNow = async () => {
    if (!view.active) return;
    setClosing(true);
    try {
      await orpc.ssh.close({ grantId: view.active.id });
      toast.success("Shell access closed.");
      reload();
    } catch (error) {
      toast.error((error as Error).message || "Couldn’t close shell access.");
    } finally {
      setClosing(false);
    }
  };

  if (!view.supported) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-5" data-testid="ssh-unsupported">
        <p className="max-w-[70ch] text-[13.5px] text-ink-2">{view.unsupportedReason}</p>
      </div>
    );
  }

  return (
    <div className="grid gap-3" data-testid="ssh-panel">
      <div className="rounded-[14px] border border-line bg-surface p-5">
        <div className="flex flex-wrap items-start gap-3">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand-ink">
            <TerminalSquare className="h-[18px] w-[18px]" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-ink">Let ControlClaw support in</div>
            <p className="mt-1 max-w-[70ch] text-[13px] text-ink-2" data-testid="ssh-what-it-sees">
              {whatItSees}
            </p>
            <p className="mt-2 max-w-[70ch] text-[13px] text-ink-2">
              No one at ControlClaw has a key to your boxes, and port 22 is closed. This grant is the only way in:
            </p>
            <ul className="mt-1 max-w-[70ch] list-disc pl-5 text-[13px] text-ink-2" data-testid="ssh-promise">
              <li>It needs a code sent to you on a channel you have connected. There is no first-use shortcut.</li>
              <li>The box ends it on its own timer, even if ControlClaw never asks it to.</li>
              <li>Every login appears on your Activity page.</li>
              <li>Every owner gets an email the moment someone at ControlClaw fetches the key.</li>
            </ul>
          </div>
        </div>

        {open ? (
          <div className="mt-4 grid gap-2 rounded-[10px] border border-ask-border bg-ask-soft p-4" data-testid="ssh-open">
            <div className="flex flex-wrap items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-ask-fg" />
              <span className="text-[13.5px] font-semibold text-ask-fg">
                {open.sudo ? "Support can open a root shell on this box right now." : "Support can open a shell on this box right now."}
              </span>
            </div>
            <Row label="ends" value={<span data-testid="ssh-open-ends">{fmt(open.endsAt)}</span>} />
            <Row label="key" value={<span className="font-mono text-[12px]">{open.fingerprint ?? "—"}</span>} />
            <Row label="logs in as" value={<span className="font-mono text-[12px]">{open.sshUser ?? "ccsupport"}</span>} />
            {/* Grants opened before T-70 were genuinely not root, so this reads the row rather
                than saying the same thing about every session ever. */}
            <Row label="root" value={open.sudo ? "yes, until the window ends" : "no"} />
            <Row
              label="key fetched by support"
              value={
                open.readCount > 0 ? (
                  <span data-testid="ssh-open-reads">
                    {open.readCount} {open.readCount === 1 ? "time" : "times"}, last {fmt(open.lastReadAt)}
                  </span>
                ) : (
                  <span data-testid="ssh-open-reads">not yet</span>
                )
              }
            />
            {open.note ? <Row label="reason given" value={open.note} /> : null}
            {view.canManage ? (
              <div className="mt-1">
                <Button size="sm" variant="outline" disabled={closing} onClick={() => void closeNow()} data-testid="ssh-close">
                  {closing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Close now
                </Button>
              </div>
            ) : null}
          </div>
        ) : view.canManage ? (
          <div className="mt-4 grid gap-3 border-t border-line/60 pt-4">
            <div className="grid gap-1.5">
              <Label htmlFor="ssh-hours">For how long</Label>
              <NativeSelect
                id="ssh-hours"
                className="h-9 w-fit rounded-md border border-line bg-bg px-2 text-[13px] text-ink"
                value={hours}
                onChange={(e) => setHours(Number(e.target.value))}
                data-testid="ssh-hours"
              >
                {view.windowOptions.map((h) => (
                  <option key={h} value={h}>
                    {HOUR_LABEL[h] ?? sshHoursText(h)}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="ssh-note">What’s wrong?</Label>
              <Textarea
                id="ssh-note"
                rows={2}
                maxLength={500}
                placeholder="The agent stopped answering after the last update."
                value={note}
                onChange={(e) => setNote(e.target.value)}
                data-testid="ssh-note"
              />
              <p className="text-[12px] text-ink-2">
                Saved with the grant. The support person who opens the session reads it, and every owner sees it in the
                access email.
              </p>
            </div>
            {change.state.error ? (
              <p className="text-[12.5px] text-block" data-testid="ssh-error">
                {change.state.error}
                {/* The one refusal with a way out, and it is on this same page (T-83). */}
                {isNoRecipients(change.state.error) ? (
                  <>
                    {" "}
                    <button type="button" className="font-semibold underline" onClick={showCodeRecipients} data-testid="ssh-no-recipients-link">
                      Who gets confirmation codes
                    </button>
                  </>
                ) : null}
              </p>
            ) : null}
            {change.state.note ? (
              <p className="text-[12.5px] text-ink-2" data-testid="ssh-note-line">
                {change.state.note}
              </p>
            ) : null}
            <div>
              <Button size="sm" disabled={change.state.busy || !note.trim() || !!pending} onClick={start} data-testid="ssh-start">
                {change.state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                Let support in for {HOUR_LABEL[hours] ?? sshHoursText(hours)}
              </Button>
            </div>
          </div>
        ) : (
          <p className="mt-4 border-t border-line/60 pt-4 text-[13px] text-ink-2" data-testid="ssh-readonly">
            Only owners and admins can let support in. You can see every grant and every login here.
          </p>
        )}
      </div>

      {view.recent.length > 0 ? (
        <div className="rounded-[14px] border border-line bg-surface p-5" data-testid="ssh-recent">
          <div className="text-[13.5px] font-semibold text-ink">Recent grants</div>
          <ul className="mt-2 grid gap-2">
            {view.recent.map((g) => (
              <li key={g.id} className="text-[13px] text-ink-2" data-testid="ssh-recent-row">
                <span className="text-ink">{g.summary || sshHoursText(g.windowHours)}</span> · {g.status}
                {g.openedAt ? `, opened ${fmt(g.openedAt)}` : ""}
                {g.endsAt ? `, until ${fmt(g.endsAt)}` : ""}
                {g.readCount > 0 ? `, key fetched ${g.readCount}×` : ""}
                {g.requestedBy ? `, granted by ${g.requestedBy}` : ""}
                {/* Why it ended, when "closed" does not say it: a reboot closes a session the box
                    was still holding, and the person who was told they had until tomorrow has to
                    be able to read that here. */}
                {g.error ? <span data-testid="ssh-recent-reason"> · {g.error}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ConfirmCodeDialog
        change={pending && pending.status === "awaiting_code" ? pending : null}
        state={change.state}
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
        warning={
          onFirewall
            ? "Confirming this gives a person at ControlClaw full root on your firewall until the window ends. They can read your channel tokens, your model provider keys and your certificate authority."
            : "Confirming this gives a person at ControlClaw full root on this machine until the window ends. Every owner gets an email when someone fetches the key, and every login appears on your Activity page."
        }
      />
    </div>
  );
}
