"use client";

import { AlertTriangle, TerminalSquare } from "lucide-react";
import { CopyButton } from "@/components/ui/copy-button";
import type { BackupView, RecoverCliView } from "../lib/backups.schema";

/**
 * The recommended way back in after a firewall rebuild: `npx @controlclaw/recover`, run on the
 * owner's own machine, with ControlClaw nowhere in the path.
 *
 * The web restore on the same page works and always will, and it asks the owner to believe one
 * thing: that the firewall key this console shows them is really their firewall's. It is served by
 * us. A compromised control plane could show its own key, the browser would seal the backup's data
 * key to it, and that backup could be read. So the console now puts the command line first and the
 * page second, with that stated plainly under it.
 *
 * **This card is typing saved, not a guarantee.** The address, the port and the certificate
 * fingerprint all came off this page, which is the thing being routed around — so the card's real
 * content is the two lines telling the owner to read the same fingerprints off the box's serial
 * console at their provider. That is the check. The command is just what to type after it passes.
 */
export function RecoverCliCard({
  cli,
  backup,
  archiveKind,
  agentName,
  /** `firewall` prints the firewall-restore command; `agent` prints the agent one. */
  mode,
}: {
  cli: RecoverCliView;
  backup: BackupView | null;
  archiveKind?: "workspace" | "state";
  /**
   * The agent's BOX name (`vm.name`), not its display name: it is what the firewall resolves
   * `--agent` against, from the identity map the control plane syncs to it. A display name would
   * be the wrong string and, being free text, the wrong shape for a command line too.
   */
  agentName?: string;
  mode: "firewall" | "agent";
}) {
  const file = backup ? `${backup.vmName.replace(/[^\w.-]+/g, "-")}-${backup.startedAt.slice(0, 10)}-${mode === "firewall" ? "firewall" : (archiveKind ?? "workspace")}.ccbak` : "your-backup.ccbak";
  const host = cli.host ?? "<your firewall's address>";
  const pin = cli.certFingerprint ?? "<the fingerprint on your firewall's console>";
  const restore =
    mode === "firewall"
      ? `${cli.command} firewall ${file} \\\n  --firewall ${host} --fingerprint ${pin}`
      : `${cli.command} agent ${file} \\\n  --firewall ${host} --agent ${shellArg(agentName ?? "<your agent>")} --fingerprint ${pin}`;
  const offline = `${cli.command} decrypt ${file}`;

  return (
    <section className="grid min-w-0 gap-3 rounded-[14px] border border-line bg-bg-2 p-4" data-testid="recover-cli-card">
      <div className="flex flex-wrap items-start gap-3">
        <TerminalSquare className="mt-0.5 h-4 w-4 shrink-0 text-ink-2" />
        <div className="min-w-0 flex-1">
          <h3 className="text-[14px] font-semibold text-ink">Restore from your own machine</h3>
          <p className="mt-1 max-w-[74ch] text-[13px] text-ink-2" data-testid="recover-cli-why">
            <strong className="text-ink">Your recovery key and data never pass through ControlClaw.</strong>
          </p>
        </div>
      </div>

      {cli.available ? null : (
        <div className="flex gap-2 rounded-[10px] border border-ask-border bg-ask-soft px-3.5 py-2.5 text-[12.5px] text-ask-fg" data-testid="recover-cli-unavailable">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{cli.reason}</span>
        </div>
      )}

      <Step n={1} title="Download the archive">
        <strong className="text-ink">Download</strong>, above.
      </Step>

      <Step n={2} title="Compare with your firewall’s serial console">
        <Fingerprints cli={cli} />
        <strong className="text-ink">Stop</strong> if they differ.
      </Step>

      <Step n={3} title={mode === "firewall" ? "Put the firewall back" : "Restore the agent"}>
        <Command value={restore} testId="recover-cli-restore" />
        It asks for the recovery key at the prompt.
      </Step>

      <Step n={4} title="Or decrypt offline">
        <Command value={offline} testId="recover-cli-decrypt" />
      </Step>
    </section>
  );
}

/**
 * A name as a shell argument. An agent's box name is a slug today, but this card writes a command
 * somebody will paste into a terminal, and a name that grew a space would otherwise silently become
 * two arguments.
 */
function shellArg(value: string): string {
  return /^[\w.@%+=:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1.5 border-t border-line/60 pt-3 first-of-type:border-0 first-of-type:pt-0">
      <div className="text-[13px] font-medium text-ink">
        {n}. {title}
      </div>
      <div className="min-w-0 max-w-[80ch] text-[12.5px] leading-relaxed text-ink-2">{children}</div>
    </div>
  );
}

function Fingerprints({ cli }: { cli: RecoverCliView }) {
  return (
    <dl className="my-1.5 grid min-w-0 gap-x-4 gap-y-0.5 font-mono text-[12px] sm:grid-cols-[auto_minmax(0,1fr)]" data-testid="recover-cli-fingerprints">
      <dt className="text-ink-2">recovery command key:</dt>
      <dd className="break-all text-ink">{cli.recoveryControlFingerprint ?? "not reported yet"}</dd>
      <dt className="text-ink-2">recovery certificate fingerprint:</dt>
      <dd className="break-all text-ink">{cli.certFingerprint ?? "not reported yet"}</dd>
    </dl>
  );
}

function Command({ value, testId }: { value: string; testId: string }) {
  return (
    <div className="my-1.5 flex min-w-0 items-start gap-2">
      {/* Wrapped rather than scrolled: a command somebody has to read and compare against their
          firewall's console is no use with half of it off the right-hand edge. */}
      <pre
        className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-[10px] border border-line bg-bg px-3 py-2.5 font-mono text-[12px] leading-relaxed text-ink"
        data-testid={testId}
      >
        {value}
      </pre>
      <CopyButton value={value.replace(/\\\n\s+/g, " ")} label="Copy" />
    </div>
  );
}
