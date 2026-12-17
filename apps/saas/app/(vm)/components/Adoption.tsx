"use client";

import { useEffect, useRef, useState } from "react";
import { Laptop, Loader2, ShieldAlert, ShieldCheck, ShieldQuestion, Unplug } from "lucide-react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { CopyButton } from "@/components/ui/copy-button";
import {
  ADOPTED_NO_UPDATER_LINE,
  ADOPTED_UPDATE_NEEDS_FIREWALL_LINE,
  ADOPTED_UPDATE_UNPAID_LINE,
  agentHereView,
  CLI_INSTALL_COMMAND,
  FIREWALL_ADDRESS_PLACEHOLDER,
  LIMITED_LINE,
  NOT_FOR_ADOPTED,
  plainText,
  type AdoptedAgentView,
  type AgentHereView,
} from "../lib/adopted";
import type { AdoptCodeView, PairCodeState } from "../lib/adopt.schema";
import type { FirewallAdoptedView } from "@/app/(mitm)/lib/firewall.schema";

/**
 * Adopting a firewall and agents the console did not create (docs/plans/byoc.md,
 * apps/saas/docs/features/byoc.md). Demo: `app/demo/adoption`.
 */

const TONE: Record<AdoptedAgentView["egressTone"], string> = {
  ok: "border-allow-border bg-allow-soft text-allow-fg",
  warn: "border-ask-border bg-ask-soft text-ask-fg",
  bad: "border-block-border bg-block-soft text-block-fg",
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message && error.message.length < 300 ? error.message : fallback;
}

// ---- The code and its command ----------------------------------------------------------------

/** Under a pairing code: it is for another machine; the firewall's own machine uses none. */
export const CODE_IS_FOR_ANOTHER_MACHINE =
  "This code is for an OpenClaw on another machine. On the firewall's own machine no code is used: Add an agent you run, The firewall's machine, says what works there.";

/** Where Node.js comes from: sudo does not see a Node installed with nvm, or a user npm prefix. */
export const NODE_NOTE = "It needs Node.js 22 or newer, installed for the whole machine (NodeSource or your distribution), not with nvm: sudo does not see that one. Skip this if the machine has it already.";

/** One command with its Copy button, scrolling inside its own box on a phone. */
function CommandLine({ command, testId }: { command: string; testId: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-lg border border-line bg-bg-2 p-2">
      <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12.5px] whitespace-nowrap text-ink" data-testid={testId}>
        {command}
      </code>
      <CopyButton value={command} label="Copy" toastMessage="Command copied" />
    </div>
  );
}

/**
 * A one-time code and the command to run with it. The code is typed when the command asks for it.
 * The first step puts ControlClaw's command line tool on the machine: nothing else installs it there.
 */
export function CodeAndCommand({
  code,
  command,
  expiresAt,
  now: fixedNow,
  note,
}: {
  code: string;
  command: string;
  expiresAt: string | null;
  now?: number;
  /** Under the command: what to put in it, when the console could not. */
  note?: React.ReactNode;
}) {
  // The clock is read after mount and every half minute, so the minutes left count down.
  const [now, setNow] = useState<number | null>(fixedNow ?? null);
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [fixedNow]);
  const minutes = expiresAt && now !== null ? Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 60_000)) : null;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="adopt-code">
      <div>
        <div className="mb-1 text-[12.5px] font-medium text-ink-2">1. On the machine, install ControlClaw&rsquo;s command line tool</div>
        <CommandLine command={CLI_INSTALL_COMMAND} testId="adopt-cli-install" />
        <p className="mt-1.5 mb-0 text-[12px] text-ink-2">{NODE_NOTE}</p>
      </div>
      <div>
        <div className="mb-1 text-[12.5px] font-medium text-ink-2">2. Run</div>
        <CommandLine command={command} testId="adopt-command" />
        {note ? <div className="mt-1.5 text-[12px] text-ink-2">{note}</div> : null}
      </div>
      <div>
        <div className="mb-1 text-[12.5px] font-medium text-ink-2">3. Type this code when it asks</div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-lg border border-line bg-surface px-3 py-1.5 font-mono text-[18px] font-semibold tracking-wider text-ink" data-testid="adopt-code-value">
            {code}
          </span>
          <CopyButton value={code} label="Copy code" toastMessage="Code copied" />
        </div>
        <p className="mt-1.5 mb-0 text-[12px] text-ink-2">
          It works once{minutes !== null ? `, for ${minutes} more minute${minutes === 1 ? "" : "s"}` : ""}. It is shown only here, now. Give it to
          nobody else: whoever uses it first adds their machine.
        </p>
      </div>
    </div>
  );
}

// ---- Add a firewall you run --------------------------------------------------------------------

/** "Add a firewall you run": for an organization with no firewall and no agents ControlClaw created. */
export function AddFirewallYouRunCard({ canManage, blocked = null, initialCode = null }: { canManage: boolean; blocked?: string | null; initialCode?: AdoptCodeView | null }) {
  const [code, setCode] = useState<AdoptCodeView | null>(initialCode);
  const [busy, setBusy] = useState(false);
  const make = async () => {
    setBusy(true);
    try {
      setCode(await orpc.adopt.firewallCode());
    } catch (error) {
      toast.error(errorText(error, "Couldn’t make a code. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="rounded-xl border border-line bg-surface p-4 sm:p-5" data-testid="adopt-firewall-card">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand-ink">
          <Laptop className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-[15px] font-semibold text-ink">Add a firewall you run</h3>
          <p className="mt-1 mb-0 max-w-[68ch] text-[13px] text-ink-2">
            Use your own machine as your firewall: a server at another cloud, a computer in your office, or Docker on one host. Its rules,
            channels and keys are set here, as for a firewall ControlClaw creates. ControlClaw cannot power, resize or back up the machine
            itself.
          </p>
          {blocked ? (
            <p className="mt-2 mb-0 text-[13px] text-ink-2" data-testid="adopt-firewall-blocked">
              {blocked}
            </p>
          ) : code ? (
            <div className="mt-4">
              <CodeAndCommand code={code.code} command={code.command} expiresAt={code.expiresAt} />
              <p className="mt-3 mb-0 text-[12.5px] text-ink-2">When it has run, this page shows the machine. Check it is yours before you confirm it.</p>
            </div>
          ) : canManage ? (
            <Button className="mt-3" onClick={make} disabled={busy} data-testid="adopt-firewall-make-code">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Get a code
            </Button>
          ) : (
            <p className="mt-2 mb-0 text-[13px] text-ink-2">Only an owner or admin can add a firewall.</p>
          )}
        </div>
      </div>
    </section>
  );
}

// ---- An adopted firewall: This is my machine, the pages address -------------------------------

/** The adopted firewall's own card: confirm it, then where browsers reach its pages. */
export function AdoptedFirewallCard({ adopted, canManage, live = true, onChanged }: { adopted: FirewallAdoptedView; canManage: boolean; live?: boolean; onChanged?: () => void }) {
  const [busy, setBusy] = useState<"confirm" | "reject" | "address" | "remove" | null>(null);
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    if (!live) return;
    setBusy("remove");
    try {
      await orpc.adopt.removeFirewall({ withAgents: adopted.agents > 0 });
      toast.success("Removed. The machine itself is left as it is.");
      onChanged?.();
    } catch (error) {
      toast.error(errorText(error, "Couldn’t remove it. Try again."));
    } finally {
      setBusy(null);
    }
  };
  const [address, setAddress] = useState(adopted.pagesAddress ?? "");
  const act = async (what: "confirm" | "reject") => {
    if (!live) return;
    setBusy(what);
    try {
      if (what === "confirm") await orpc.adopt.confirmFirewall();
      else await orpc.adopt.rejectFirewall();
      toast.success(what === "confirm" ? "Confirmed. Your firewall gets its settings now." : "Removed. That machine gets nothing from ControlClaw.");
      onChanged?.();
    } catch (error) {
      toast.error(errorText(error, "That didn’t work. Try again."));
    } finally {
      setBusy(null);
    }
  };
  const saveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!live) return;
    setBusy("address");
    try {
      await orpc.adopt.pagesAddress({ name: address });
      toast.success("Saved. Your firewall uses it within a few seconds.");
      onChanged?.();
    } catch (error) {
      toast.error(errorText(error, "Couldn’t save the address."));
    } finally {
      setBusy(null);
    }
  };
  const facts: Array<[string, string | null]> = [
    ["Key fingerprint", adopted.fingerprint],
    ["Machine name", adopted.hostname],
    ["Seen from", adopted.seenFrom ? (adopted.seenFromTrusted ? adopted.seenFrom : `${adopted.seenFrom} (as the request said: this console cannot check it)`) : null],
    ["Runs as", adopted.install === "docker" ? "Docker container" : adopted.install === "host" ? "Services on the machine" : null],
    ["Version", adopted.version],
  ];
  return (
    <section
      className={cn("rounded-xl border p-4 sm:p-5", adopted.confirmed ? "border-line bg-surface" : "border-ask-border bg-ask-soft")}
      data-testid={adopted.confirmed ? "adopted-firewall-card" : "adopted-firewall-confirm"}
    >
      <div className="flex items-start gap-3">
        <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", adopted.confirmed ? "bg-bg-2 text-ink-2" : "bg-surface text-ask-fg")}>
          {adopted.confirmed ? <ShieldCheck className="h-4.5 w-4.5" /> : <ShieldQuestion className="h-4.5 w-4.5" />}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="m-0 text-[15px] font-semibold text-ink">{adopted.confirmed ? "A firewall you run" : "Is this your machine?"}</h3>
          <p className="mt-1 mb-0 max-w-[68ch] text-[13px] text-ink-2">
            {adopted.confirmed
              ? "This firewall runs on your own machine. ControlClaw sets its rules, channels and keys; powering, resizing and backing up the machine are yours."
              : "A machine used your code. Compare the key fingerprint with the one the command printed on your machine. Until you confirm, it gets no rules, settings or commands."}
          </p>
          <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-[max-content_1fr]">
            {facts
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-ink-2">{k}</dt>
                  <dd className="m-0 min-w-0 font-mono text-[12.5px] break-all text-ink" data-testid={`adopted-fact-${k.toLowerCase().replace(/\s+/g, "-")}`}>
                    {v}
                  </dd>
                </div>
              ))}
          </dl>
          {adopted.notAdded > 0 ? (
            <p className="mt-3 mb-0 rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="adopted-not-added">
              {adopted.notAdded} agent{adopted.notAdded === 1 ? "" : "s"} paired on the firewall {adopted.notAdded === 1 ? "is" : "are"} not added: your plan&rsquo;s
              limit. Change your plan, or remove an agent, and {adopted.notAdded === 1 ? "it is" : "they are"} added within a minute.
            </p>
          ) : null}
          {adopted.confirmed && !adopted.updater ? (
            <p className="mt-3 mb-0 text-[13px] text-ink-2" data-testid="adopted-no-updater">
              {ADOPTED_NO_UPDATER_LINE}
            </p>
          ) : adopted.confirmed && adopted.updatesUnpaid ? (
            <p className="mt-3 mb-0 text-[13px] text-ink-2" data-testid="adopted-update-unpaid">
              {ADOPTED_UPDATE_UNPAID_LINE}
            </p>
          ) : adopted.confirmed && adopted.updateCode === false ? (
            <p className="mt-3 mb-0 text-[13px] text-ink-2" data-testid="adopted-update-needs-firewall">
              {ADOPTED_UPDATE_NEEDS_FIREWALL_LINE}
            </p>
          ) : null}
          {!adopted.confirmed && canManage ? (
            <div className="mt-4 flex flex-wrap gap-2">
              <Button onClick={() => act("confirm")} disabled={!!busy} data-testid="adopted-firewall-confirm-button">
                {busy === "confirm" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                This is my machine
              </Button>
              <Button variant="outline" onClick={() => act("reject")} disabled={!!busy} data-testid="adopted-firewall-reject-button">
                Not mine, remove it
              </Button>
            </div>
          ) : null}
          {adopted.confirmed ? (
            <form className="mt-4 flex max-w-[560px] flex-col gap-1.5" onSubmit={saveAddress} data-testid="adopted-pages-address">
              <label className="text-[12.5px] font-medium text-ink-2" htmlFor="pages-address">
                Where your browser reaches its pages
              </label>
              <div className="flex flex-wrap gap-2">
                <Input
                  id="pages-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="fw.example.com"
                  className="min-w-0 flex-1 basis-48"
                  disabled={!canManage || !!busy}
                />
                {canManage ? (
                  <Button type="submit" variant="outline" disabled={!!busy || !address.trim() || address.trim() === adopted.pagesAddress}>
                    {busy === "address" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                    Save
                  </Button>
                ) : null}
              </div>
              <p className="m-0 text-[12px] text-ink-2">
                A hostname or IPv4 address with HTTPS in front of it (Caddy, Tailscale Serve, or an SSH tunnel). Website logins, Logs and Team
                chat open there.
              </p>
            </form>
          ) : null}
          {adopted.confirmed && canManage ? (
            <div className="mt-4 flex flex-col items-start gap-2" data-testid="adopted-remove">
              {removing ? (
                <>
                  <p className="m-0 max-w-[68ch] text-[13px] text-ink-2">
                    {adopted.agents > 0
                      ? `This also removes the ${adopted.agents === 1 ? "agent" : `${adopted.agents} agents`} you run behind it from ControlClaw. `
                      : ""}
                    The firewall is told to forget its agents, and the machine itself is left as it is. Afterwards you can add another firewall, or have
                    ControlClaw create one.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="destructive" size="sm" onClick={() => void remove()} disabled={!!busy} data-testid="adopted-remove-confirm">
                      {busy === "remove" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                      {adopted.agents > 0 ? "Remove the firewall and its agents" : "Remove the firewall"}
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => setRemoving(false)} disabled={!!busy}>
                      Cancel
                    </Button>
                  </div>
                </>
              ) : (
                <Button variant="outline" size="sm" onClick={() => setRemoving(true)} data-testid="adopted-remove-open">
                  Remove this firewall
                </Button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

// ---- Add an agent you run ----------------------------------------------------------------------

function slugOf(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

/** Polls the pairing code a firewall makes for a new agent, and shows it once. */
function usePairCode(target: { vmId: string; commandId: string } | null) {
  const [state, setState] = useState<PairCodeState | null>(null);
  const stop = useRef(false);
  useEffect(() => {
    if (!target) return;
    stop.current = false;
    setState({ state: "waiting" });
    let tries = 0;
    const tick = async () => {
      if (stop.current) return;
      try {
        const s = await orpc.adopt.pairCode(target);
        if (stop.current) return;
        setState(s);
        if (s.state !== "waiting") return;
      } catch (error) {
        setState({ state: "failed", message: errorText(error, "Couldn’t read the code.") });
        return;
      }
      tries++;
      if (tries > 60) {
        setState({ state: "failed", message: "Your firewall did not answer within two minutes. Check that it is running, then try again." });
        return;
      }
      setTimeout(tick, 2000);
    };
    void tick();
    return () => {
      stop.current = true;
    };
  }, [target]);
  return state;
}

/** The code part of the dialog: waiting, the code once, or why there is none. */
export function PairCodeView({ state, command, note, onRenew }: { state: PairCodeState | null; command: string; note?: React.ReactNode; onRenew?: () => void }) {
  if (!state || state.state === "waiting") {
    return (
      <div className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="adopt-pair-waiting">
        <Loader2 className="h-4 w-4 animate-spin" />
        Asking your firewall for a code. This takes a few seconds.
      </div>
    );
  }
  if (state.state === "ready") return <CodeAndCommand code={state.code} command={command} expiresAt={state.expiresAt} note={note} />;
  if (state.state === "paired") return <p className="m-0 text-[13px] text-allow-fg" data-testid="adopt-pair-paired">Paired. The agent is on your list.</p>;
  return (
    <div className="flex flex-col items-start gap-2 text-[13px]" data-testid="adopt-pair-problem">
      <p className="m-0 text-ink-2">{state.state === "shown" ? "The code was shown already. Get a new one if it was lost." : state.message}</p>
      {onRenew ? (
        <Button variant="outline" size="sm" onClick={onRenew}>
          Get a new code
        </Button>
      ) : null}
    </div>
  );
}

type AgentTarget = { vmId: string; commandId: string; command: string; firewallAddress: string | null };
export type AgentWhere = "remote" | "here";

const WHERE: Array<{ value: AgentWhere; label: string; detail: string }> = [
  { value: "remote", label: "Another machine", detail: "It connects to the firewall over WireGuard. The firewall's UDP port must be open to it." },
  { value: "here", label: "The firewall's machine", detail: "Next to a firewall in Docker. It pairs by itself, with no code." },
];

/** Where the agent runs: the dialog shows the command for that place (byoc.md, "Where the agent can be"). */
export function WherePicker({ value, onChange, here }: { value: AgentWhere; onChange: (where: AgentWhere) => void; here?: AgentHereView | null }) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0" data-testid="adopt-agent-where">
      <legend className="mb-1 text-[13px] font-medium text-ink">Where does this OpenClaw run?</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {WHERE.map((w) => (
          <label
            key={w.value}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-[13px]",
              value === w.value ? "border-brand bg-brand-soft" : "border-line bg-surface",
            )}
          >
            <input type="radio" name="adopt-agent-where" className="mt-0.5" checked={value === w.value} onChange={() => onChange(w.value)} data-testid={`adopt-agent-where-${w.value}`} />
            <span className="min-w-0">
              <span className="block font-medium text-ink">{w.label}</span>
              <span className="block text-[12px] text-ink-2">
                {w.value === "here" && here && !here.supported ? "Not beside a firewall installed with install.sh." : w.detail}
              </span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The command for another machine, and what to fill in when the console does not know the firewall's address. */
export function commandFor(target: Pick<AgentTarget, "command" | "firewallAddress">): { command: string; note: React.ReactNode } {
  return {
    command: target.command,
    note: target.firewallAddress ? (
      <>
        <span className="font-mono">{target.firewallAddress}</span> is where your firewall was seen. If the agent reaches it at another address, use that one.
      </>
    ) : (
      <>
        Replace <span className="font-mono">{FIREWALL_ADDRESS_PLACEHOLDER}</span> with the address the agent&rsquo;s machine reaches your firewall at: the one{" "}
        <span className="font-mono">install</span> printed for WireGuard (&ldquo;reached at …&rdquo;).
      </>
    ),
  };
}

/**
 * An OpenClaw on the firewall's own machine: no code from here. Next to a firewall in Docker the
 * firewall pairs it by itself; next to an `install.sh` firewall it cannot pair (PR 888), so this says
 * so and offers another machine.
 */
export function HereGuide({ here, onOtherMachine }: { here: AgentHereView; onOtherMachine?: () => void }) {
  if (!here.supported) {
    return (
      <div className="flex flex-col items-start gap-2" data-testid="adopt-agent-here-unsupported">
        <p className="m-0 rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg">{here.line}</p>
        {onOtherMachine ? (
          <Button variant="outline" size="sm" onClick={onOtherMachine}>
            Use another machine
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="adopt-agent-here">
      <div>
        <div className="mb-1 text-[12.5px] font-medium text-ink-2">1. On the firewall&rsquo;s machine, install ControlClaw&rsquo;s command line tool</div>
        <CommandLine command={CLI_INSTALL_COMMAND} testId="adopt-here-cli-install" />
        <p className="mt-1.5 mb-0 text-[12px] text-ink-2">{NODE_NOTE}</p>
      </div>
      <div className="flex flex-col gap-2">
        <div className="text-[12.5px] font-medium text-ink-2">2. Run</div>
        {here.commands.map((c) => (
          <CommandLine key={c} command={c} testId="adopt-here-command" />
        ))}
        <p className="m-0 text-[12px] text-ink-2">{here.line}</p>
      </div>
    </div>
  );
}

/** "Add an agent you run": its name, then a pairing code from the firewall and the command. */
export function AddAgentYouRunDialog({
  open,
  onOpenChange,
  onAdded,
  live = true,
  initialTarget = null,
  initialError = null,
  initialWhere = "remote",
  initialCode = null,
  here = agentHereView(null, ""),
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded?: () => void;
  /** False on the demo: nothing is called, and the states below are drawn as given. */
  live?: boolean;
  initialTarget?: AgentTarget | null;
  initialError?: string | null;
  initialWhere?: AgentWhere;
  initialCode?: PairCodeState | null;
  /** What to do for an OpenClaw on the firewall's own machine (the adoption state's `here`). */
  here?: AgentHereView | null;
}) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [where, setWhere] = useState<AgentWhere>(initialWhere);
  // Why the add was refused (the plan's limit, no price for the line, not allowed): said in the
  // dialog, next to the button that was pressed. A toast went behind the dialog and was missed.
  const [error, setError] = useState<string | null>(initialError);
  const [target, setTarget] = useState<AgentTarget | null>(initialTarget);
  const code = usePairCode(live ? target : null);
  useEffect(() => {
    if (!open) {
      setName("");
      setSlug("");
      setSlugEdited(false);
      setTarget(initialTarget);
      setError(initialError);
      setWhere(initialWhere);
    }
    // The demo's starting state is fixed; a closed dialog goes back to it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!live) return;
    setBusy(true);
    setError(null);
    try {
      const r = await orpc.adopt.addAgent({ name: name.trim(), slug: slug.trim() });
      setTarget({ vmId: r.vmId, commandId: r.commandId, command: r.command, firewallAddress: r.firewallAddress });
      onAdded?.();
    } catch (error) {
      setError(errorText(error, "Couldn’t add the agent. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const renew = async () => {
    if (!target || !live) return;
    try {
      const r = await orpc.adopt.renewPairCode({ vmId: target.vmId });
      setError(null);
      setTarget({ vmId: r.vmId, commandId: r.commandId, command: r.command, firewallAddress: r.firewallAddress });
    } catch (error) {
      setError(errorText(error, "Couldn’t get a new code."));
    }
  };
  const shown = target ? commandFor(target) : null;
  const guide = here ?? agentHereView(null, "");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]" data-testid="adopt-agent-dialog">
        <DialogHeader>
          <DialogTitle>Add an agent you run</DialogTitle>
          <DialogDescription>
            An OpenClaw on your own machine, behind your firewall: on another machine over WireGuard, or next to a firewall in Docker.
          </DialogDescription>
        </DialogHeader>
        {target && shown ? (
          <div className="flex min-w-0 flex-col gap-4">
            <PairCodeView state={live ? code : initialCode} command={shown.command} note={shown.note} onRenew={renew} />
            {error ? (
              <p className="m-0 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" role="alert" data-testid="adopt-agent-error">
                {error}
              </p>
            ) : null}
          </div>
        ) : (
          <form id="adopt-agent-form" className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
            <WherePicker
              value={where}
              onChange={(w) => {
                setWhere(w);
                // A refusal is about the agent the other place makes; it does not carry over.
                setError(null);
              }}
              here={guide}
            />
            {where === "here" ? (
              <HereGuide here={guide} onOtherMachine={() => setWhere("remote")} />
            ) : (
            <>
            <label className="flex flex-col gap-1 text-[13px] font-medium text-ink">
              Name
              <Input
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!slugEdited) setSlug(slugOf(e.target.value));
                }}
                placeholder="Sales assistant"
                maxLength={63}
                data-testid="adopt-agent-name"
                required
              />
            </label>
            <label className="flex flex-col gap-1 text-[13px] font-medium text-ink">
              Short name
              <Input
                value={slug}
                onChange={(e) => {
                  setSlug(e.target.value.toLowerCase());
                  setSlugEdited(true);
                }}
                placeholder="sales-assistant"
                maxLength={63}
                data-testid="adopt-agent-slug"
                required
              />
              <span className="text-[12px] font-normal text-ink-2">Lowercase letters, numbers and dashes. Unique across ControlClaw.</span>
            </label>
            <p className="m-0 text-[12.5px] text-ink-2" data-testid="adopt-agent-openclaw-first">
              OpenClaw must be on that machine first, installed on the machine itself, not in Docker: the connection over WireGuard captures the machine&rsquo;s own traffic.
              Without it, run <span className="font-mono">sudo controlclaw openclaw install --host</span> there. The pairing code lasts 10 minutes, so install it before you get one.
            </p>
            <p className="m-0 text-[12.5px] text-ink-2">{LIMITED_LINE}</p>
            </>
            )}
            {error ? (
              <p className="m-0 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" role="alert" data-testid="adopt-agent-error">
                {error}
              </p>
            ) : null}
          </form>
        )}
        <DialogFooter>
          {target || where === "here" ? (
            <Button onClick={() => onOpenChange(false)} data-testid="adopt-agent-done">Done</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" form="adopt-agent-form" disabled={busy || !name.trim() || !slug.trim()} data-testid="adopt-agent-submit">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Get a pairing code
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- An adopted agent on its card and its page --------------------------------------------------

/** One line on an agent's card: waiting to pair, unreachable, or what enforces its egress. */
export function AdoptedAgentCardLine({ adopted }: { adopted: AdoptedAgentView }) {
  if (adopted.unpaired) {
    return (
      <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-block-fg" title={adopted.unpaired.line} data-testid="adopted-card-unpaired">
        <Unplug className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate">{adopted.unpaired.replacedBy && adopted.unpaired.sure ? "Paired again as a new agent: remove this one" : "No longer paired with the firewall"}</span>
      </div>
    );
  }
  if (adopted.pairing) {
    return (
      <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-ask-fg" data-testid="adopted-card-pairing">
        <Unplug className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate">Waiting for its pairing code</span>
      </div>
    );
  }
  if (adopted.unreachable) {
    return (
      <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-block-fg" title={adopted.unreachable} data-testid="adopted-card-unreachable">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate">{adopted.unreachable}</span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-ink-2" title={`${adopted.egressLine} ${adopted.level === "limited" ? LIMITED_LINE : ""}`} data-testid="adopted-card-line">
      <Laptop className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 truncate">You run it{adopted.level === "limited" ? " · Limited" : ""}</span>
    </div>
  );
}

/** On an adopted agent's settings: the egress line, what it lacks, why actions are hidden, and pairing. */
export function AdoptedAgentPanel({
  adopted,
  vmId,
  name = "this agent",
  canManage,
  live = true,
}: {
  adopted: AdoptedAgentView;
  vmId: string;
  /** The agent's short name, typed to confirm Remove (as Danger zone asks). */
  name?: string;
  canManage: boolean;
  live?: boolean;
}) {
  const [target, setTarget] = useState<AgentTarget | null>(null);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [typed, setTyped] = useState("");
  const router = useRouter();
  // The one action for a row its firewall no longer lists (F3): the usual delete, which keeps the firewall.
  const remove = async () => {
    if (!live) return;
    setRemoving(true);
    try {
      await orpc.vm.deleteVm({ id: vmId, keepFirewall: true });
      toast.success(adopted.unpaired?.replacedBy ? "Removed. The new agent is added within a minute." : "Removed.");
      router.push("/dashboard/agents");
    } catch (error) {
      toast.error(errorText(error, "Couldn’t remove the agent."));
      setRemoving(false);
    }
  };
  const code = usePairCode(target);
  // A code is only for another machine: one on the firewall's machine pairs with no code (`HereGuide`).
  const shown = target ? commandFor(target) : null;
  const renew = async () => {
    if (!live) return;
    try {
      const r = await orpc.adopt.renewPairCode({ vmId });
      setTarget({ vmId: r.vmId, commandId: r.commandId, command: r.command, firewallAddress: r.firewallAddress });
    } catch (error) {
      toast.error(errorText(error, "Couldn’t get a code."));
    }
  };
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4" data-testid="adopted-agent-panel">
      <h3 className="m-0 text-[14px] font-semibold text-ink">An agent you run</h3>
      {adopted.pairing ? (
        <div className="flex flex-col gap-2">
          <p className="m-0 text-[13px] text-ink-2">It is waiting for its pairing code to be used on the machine.</p>
          {target && shown ? (
            <div className="flex min-w-0 flex-col gap-2">
              <PairCodeView state={code} command={shown.command} note={shown.note} onRenew={renew} />
              <p className="m-0 text-[12px] text-ink-2" data-testid="adopted-agent-code-remote-only">{CODE_IS_FOR_ANOTHER_MACHINE}</p>
            </div>
          ) : canManage ? (
            <Button variant="outline" size="sm" className="self-start" onClick={renew} data-testid="adopted-agent-new-code">
              Get a pairing code
            </Button>
          ) : null}
        </div>
      ) : null}
      {adopted.unpaired ? (
        <div className="flex flex-col items-start gap-2 rounded-lg border border-block-border bg-block-soft px-3 py-2" data-testid="adopted-agent-unpaired">
          <p className="m-0 text-[13px] text-block-fg">{adopted.unpaired.line}</p>
          {canManage ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setTyped("");
                setConfirmRemove(true);
              }}
              data-testid="adopted-agent-remove-unpaired"
            >
              Remove this agent
            </Button>
          ) : null}
        </div>
      ) : null}
      {/* Asked first, as Danger zone asks: the mark rests on the firewall's word (review finding 6). */}
      <AlertDialog open={confirmRemove} onOpenChange={(open) => !open && !removing && setConfirmRemove(false)}>
        <AlertDialogContent data-testid="adopted-agent-remove-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Remove {plainText(name, 64)}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  This removes the agent from ControlClaw: its name, its settings, and the rules and approvals that name it. Its channels stay with
                  your organization, on no agent, and another agent can take them from Add channel. Nothing changes on the machine.
                </p>
                <p>
                  Remove it only if its machine was paired again or disconnected. If the firewall left it out by mistake, it does not come back by
                  itself: its machine would have to pair again.
                </p>
                <p>
                  {/* The name as plain text: a paired name may carry invisible characters nobody can type. */}
                  Type <span className="font-mono font-semibold text-ink">{plainText(name, 64)}</span> to confirm.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={plainText(name, 64) ?? ""} autoComplete="off" disabled={removing} data-testid="adopted-agent-remove-input" />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
            <Button variant="destructive" className="disabled:opacity-50" disabled={plainText(typed, 64) !== plainText(name, 64) || removing} onClick={() => void remove()} data-testid="adopted-agent-remove-submit">
              {removing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Remove agent
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {adopted.updates ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-ask-border bg-ask-soft px-3 py-2" data-testid="adopted-agent-updates">
          <p className="m-0 text-[13px] text-ask-fg">{adopted.updates.line}</p>
          {adopted.updates.command ? <CommandLine command={adopted.updates.command} testId="adopted-agent-updates-command" /> : null}
          <p className="m-0 text-[12px] text-ink-2">{adopted.updates.note}</p>
        </div>
      ) : null}
      {adopted.unreachable && !adopted.unpaired ? (
        <p className="m-0 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="adopted-agent-unreachable">
          {adopted.unreachable} Start, stop, settings and status wait until it answers again.
        </p>
      ) : null}
      {!adopted.pairing ? (
        <p className={cn("m-0 rounded-lg border px-3 py-2 text-[13px]", TONE[adopted.egressTone])} data-testid="adopted-agent-egress">
          {adopted.egressLine}
        </p>
      ) : null}
      {adopted.level === "limited" ? (
        <p className="m-0 text-[13px] text-ink-2" data-testid="adopted-agent-limited">
          {LIMITED_LINE}
        </p>
      ) : null}
      <p className="m-0 text-[12.5px] text-ink-2" data-testid="adopted-agent-hidden">
        {NOT_FOR_ADOPTED}
      </p>
      {adopted.agentAddr ? (
        <p className="m-0 text-[12.5px] text-ink-2">
          Its firewall calls it at <span className="font-mono">{adopted.agentAddr}</span>.
        </p>
      ) : null}
    </section>
  );
}
