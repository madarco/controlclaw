"use client";

import { useEffect, useRef, useState } from "react";
import { BookOpen, PenLine } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Card, ChoiceCards, Pill } from "@/app/(dashboard)/components/console-ui";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { BrainChangeView, BrainScopeId } from "../lib/brain.schema";
import { endOfDay } from "./BrainClients";

/**
 * The Connect page (`/dashboard/brain/connect`): an outside AI app signed in on the brain, and the
 * brain sent the browser here (T-219). The person chooses what the app may do and an end date; an
 * owner or admin types the firewall's code; then the browser goes back to the brain, which sends it
 * on to the app.
 *
 * `demo` renders a fixed state and never calls the server.
 */

export type BrainConnectProps = {
  /** The sign-in's id on the brain. */
  req: string;
  /** The brain the app signed in on. */
  brainHost: string;
  /** The app's name and site, as the brain has them (never the link's own words). */
  name: string;
  site: string;
  /** The brain already has it approved (the page was reloaded after the code was typed). */
  approvedOnBrain?: boolean;
  /** Why this sign-in cannot go on here (another organization's brain, no brain, a bad link). */
  refusal: string | null;
  /** The reader may type the code (owner or admin). */
  canConfirm: boolean;
  demo?: { change: BrainChangeView | null; phase?: "approved" };
};

function blank(changeId: string): BrainChangeView {
  return {
    id: changeId,
    agentVmId: null,
    clientId: null,
    kind: "client_connect",
    scope: "read",
    summary: "",
    status: "queued",
    tofu: false,
    sentVia: null,
    attemptsLeft: null,
    expiresAt: null,
    error: null,
    createdAt: new Date().toISOString(),
    stuck: false,
  };
}

/** Where the approval secret survives a reload of this tab (and only this tab). */
const stored = (req: string) => `brain-connect-approval:${req}`;

export function BrainConnect({ req, brainHost, name, site, approvedOnBrain = false, refusal, canConfirm, demo }: BrainConnectProps) {
  const live = !demo;
  const [scope, setScope] = useState<BrainScopeId>("read");
  const [until, setUntil] = useState("");
  // Tomorrow, the earliest end date: read once, not on every render.
  const [tomorrow] = useState(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
  const [approved, setApproved] = useState(demo?.phase === "approved");
  // The approval secret the server gave this page when it asked. The brain hands the app its code
  // only to this browser showing it, so it lives in this tab only (memory, and sessionStorage for a
  // reload). A ref too, as `onDone` may be the first render's.
  const [approval, setApproval] = useState("");
  const approvalRef = useRef("");
  const backTo = (secret: string) => `https://${brainHost}/oauth/authorize/done?req=${encodeURIComponent(req)}&approval=${encodeURIComponent(secret)}`;
  const change = useFirewallChange<BrainChangeView>({
    live,
    initial: demo?.change ?? null,
    blank,
    rpc: { getChange: orpc.brain.change, confirm: orpc.brain.confirm, cancel: orpc.brain.cancel },
    onSettled: () => undefined,
    onDone: (c) => {
      if (c.status !== "applied") return;
      setApproved(true);
      // Back to the brain, which hands the app its one-time code.
      window.location.href = backTo(approvalRef.current);
    },
  });
  const { tracking, state, setState } = change;

  // Reloaded after the code was typed: this tab still holds the secret, so go on to the app.
  useEffect(() => {
    if (!live || !approvedOnBrain || refusal) return;
    let secret: string | null = null;
    try {
      secret = sessionStorage.getItem(stored(req));
    } catch {
      secret = null;
    }
    if (!secret) return;
    approvalRef.current = secret;
    setApproval(secret);
    setApproved(true);
    window.location.href = backTo(secret);
    // backTo only reads props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, approvedOnBrain, refusal, req]);
  const codeChange = tracking?.status === "awaiting_code" && canConfirm ? tracking : null;

  const ask = () => {
    if (!live) return;
    setState({ busy: true, error: null, note: "Asking your firewall…" });
    void orpc.brain
      .clientRequest({ req, brainHost, scope, expiresAt: endOfDay(until) })
      .then((r) => {
        approvalRef.current = r.approval;
        setApproval(r.approval);
        try {
          sessionStorage.setItem(stored(req), r.approval);
        } catch {
          // No storage: a reload before the code means starting again in the app.
        }
        change.setTracking({ ...blank(r.changeId), clientId: r.clientId, scope });
      })
      .catch((error: Error) => setState({ busy: false, error: error.message || "Couldn’t ask for approval. Try again.", note: null }));
  };

  const failed = !tracking && state.error;
  const waiting = tracking && !approved;

  return (
    <div className="mx-auto w-full max-w-[560px] py-6" data-testid="brain-connect">
      <Card className="p-5">
        <div className="text-[12.5px] font-medium tracking-wide text-ink-2 uppercase">Connect an outside app to the brain</div>
        <h1 className="mt-1 text-[20px] leading-tight font-semibold text-pretty break-words text-ink" data-testid="brain-connect-name">
          {name || "An MCP client"}
        </h1>
        {site ? (
          <div className="mt-0.5 text-[13px] break-all text-ink-2" data-testid="brain-connect-site">
            Signs in from {site}
          </div>
        ) : null}

        {refusal ? (
          <p className="mt-4 text-[14px] text-pretty text-block-fg" data-testid="brain-connect-refusal">
            {refusal}
          </p>
        ) : approved ? (
          <div className="mt-4" data-testid="brain-connect-approved">
            <Pill tone="allow">Approved</Pill>
            <p className="mt-2 text-[14px] text-ink-2">
              Taking you back to {name || "the app"}. If nothing happens,{" "}
              <a className="text-brand underline" href={backTo(approval)}>
                continue here
              </a>
              .
            </p>
          </div>
        ) : waiting ? (
          <div className="mt-4" data-testid="brain-connect-waiting">
            <Pill tone="ask">{tracking.status === "awaiting_code" ? "Waiting for the code" : "Asking your firewall"}</Pill>
            <p className="mt-2 text-[14px] text-pretty text-ink-2">
              {tracking.status === "awaiting_code"
                ? canConfirm
                  ? `Your firewall sent a code${tracking.sentVia ? ` (${tracking.sentVia.replace(/^[a-z]+:/, "via ")})` : ""}. Type it in the dialog.`
                  : "Your firewall sent a code to the organization’s owners and admins. One of them types it on the Brain page; this page moves on by itself."
                : tracking.stuck
                  ? "Your firewall hasn’t picked this up yet. It may be busy or offline."
                  : "Your firewall is checking the request."}
            </p>
            <Button className="mt-3" size="sm" variant="outline" disabled={state.busy} onClick={() => void change.cancel()} data-testid="brain-connect-cancel">
              Cancel
            </Button>
          </div>
        ) : (
          <>
            <p className="mt-4 text-[14px] text-pretty text-ink-2">
              It will see everything in your organization’s brain: what every connected agent and app saved. Choose what it may do.
            </p>
            <ChoiceCards<BrainScopeId>
              name="brain-connect-scope"
              aria-label="What the app may do"
              value={scope}
              onChange={setScope}
              columns={2}
              options={[
                { value: "read", title: "Read only", text: "Search and read the brain.", icon: BookOpen, "data-testid": "brain-connect-read" },
                { value: "read_write", title: "Read and write", text: "Also save to it.", icon: PenLine, "data-testid": "brain-connect-write" },
              ]}
              data-testid="brain-connect-scope"
            />
            <label className="mt-4 block text-[13px] font-medium text-ink" htmlFor="brain-connect-until">
              End date <span className="font-normal text-ink-2">(optional)</span>
            </label>
            <input
              id="brain-connect-until"
              type="date"
              className="mt-1 h-9 w-full max-w-[220px] rounded-[8px] border border-line bg-bg px-2 text-[14px] text-ink"
              min={tomorrow}
              value={until}
              onChange={(e) => setUntil(e.currentTarget.value)}
              data-testid="brain-connect-until"
            />
            <p className="mt-1 text-[12.5px] text-ink-2">The app stops working with the brain after this day. Leave it empty for no end date.</p>
            <p className="mt-4 text-[13px] text-pretty text-ink-2">
              {canConfirm
                ? "Your firewall then sends you a code to type here."
                : "Your firewall then sends a code to the organization’s owners and admins; one of them approves it."}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button disabled={state.busy} onClick={ask} data-testid="brain-connect-ask">
                Ask for approval
              </Button>
            </div>
          </>
        )}

        {failed || (tracking && state.error) ? (
          <p className="mt-3 text-[13px] text-block-fg" data-testid="brain-connect-error">
            {state.error}
          </p>
        ) : null}
        {state.note && !waiting && !failed ? <p className="mt-3 text-[13px] text-ink-2">{state.note}</p> : null}
      </Card>

      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        sender="Your firewall"
        onSubmit={(code) => {
          setState({ busy: true, error: null, note: null });
          void change.confirm(code);
        }}
        onCancel={() => void change.cancel()}
        warning="Confirming this lets the app named in the message read everything in the brain (and save to it, with read and write) until you remove it or its end date."
      />
    </div>
  );
}
