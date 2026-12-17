"use client";

import type { ComponentProps } from "react";
import { Disclosure } from "@controlclaw/console-ui/kit/console-ui";
import { FirewallPanel as SharedFirewallPanel } from "@controlclaw/console-ui/firewall/panel";
import { AutoUpdatesPanel } from "@/app/(vm)/components/AutoUpdates";
import { canHardReboot } from "@/app/(vm)/lib/hard-reboot";
import { FirewallDoctorSection } from "@/app/(doctor)/components/AgentDoctorPage";
import type { DoctorView } from "@/app/(doctor)/lib/doctor.schema";
import { SupportAccessPanel } from "@/app/(ssh)/components/SupportAccessPanel";
import { DiskEncryptionPanel } from "@/app/(vm)/components/DiskEncryptionPanel";
import type { DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import type { SshAccessView } from "@/app/(ssh)/lib/ssh.schema";
import { AgentMcpCard } from "@/app/(mcp)/components/AgentMcpCard";
import type { AgentMcpView } from "@/app/(mcp)/lib/agent-mcp.schema";
import { AdoptedFirewallCard } from "@/app/(vm)/components/Adoption";

type SharedProps = ComponentProps<typeof SharedFirewallPanel>;

/**
 * The shared Firewall page (`@controlclaw/console-ui`) with the console's own settings rows:
 * Doctor, the agent MCP, Support access and the encrypted disk before Advanced, automatic updates
 * after it, and the hard reboot at Hetzner.
 */
export function FirewallPanel({
  ssh = null,
  disk = null,
  vmId = null,
  agentMcp = null,
  doctor = null,
  live = true,
  ...props
}: Omit<SharedProps, "settings" | "hardReboot"> & {
  /** Rescue shell access for this box. Null when there is no firewall box to open. */
  ssh?: SshAccessView | null;
  /** This box's encrypted disk. Null when there is no firewall box. */
  disk?: DiskStatusView | null;
  /** The firewall box's id, needed to unlock it. */
  vmId?: string | null;
  /** "Agents can edit ControlClaw settings" (the agent MCP). Null on the demo page (`app/demo/agent-mcp` has its own). */
  agentMcp?: AgentMcpView | null;
  /** Demo page only: the Doctor row's state. A live page loads it itself. */
  doctor?: DoctorView | null;
}) {
  return (
    <SharedFirewallPanel
      {...props}
      live={live}
      hardReboot={{ canReboot: canHardReboot }}
      settings={({ view, onHardReboot }) => {
        // A locked store is why the rest of this page cannot read anything, and it is the one thing an
        // owner has to act on, so it is never folded away silently.
        const diskLocked = disk?.state === "locked";
        // The demo page has no Doctor to load, so it shows the row only for the state it passes in.
        const showDoctor = !!view.box?.id && view.box.hasServer && (live || doctor !== null);
        // A firewall on the organization's own machine (docs/plans/byoc.md): This is my machine,
        // then where its pages are. First, because until it is confirmed nothing else here applies.
        const adopted = view.box?.adopted ?? null;
        const before = adopted || agentMcp || (showDoctor && view.box) || ssh || (disk && vmId);
        // Not confirmed yet: This is my machine goes above the whole page, since nothing else applies until then.
        const adoptedCard = adopted ? <AdoptedFirewallCard adopted={adopted} canManage={view.canManage} live={live} onChanged={() => window.location.reload()} /> : null;
        return {
          top: adopted && !adopted.confirmed ? adoptedCard : null,
          beforeAdvanced: before ? (
            <>
              {adopted?.confirmed ? adoptedCard : null}

              {/* Doctor on the firewall itself (docs/plans/doctor-rescue.md), collapsed like the rows after it.
                  It opens by itself for #doctor and while a repair is waiting or running. When the firewall
                  does not answer, it points at the hard reboot in the Restart menu above. */}
              {/* What agents may read and ask to change in ControlClaw, collapsed like the rows after it.
                  Their calls go through this firewall's gate, and the summary says when the firewall needs
                  an update. A link to `AGENT_MCP_HREF` opens it. */}
              {agentMcp ? <AgentMcpCard initial={agentMcp} live={live} /> : null}

              {showDoctor && view.box ? <FirewallDoctorSection firewallId={view.box.id} initial={doctor} live={live} onHardReboot={onHardReboot} /> : null}

              {/* Rescue shell access, collapsed: it is rare, and the copy inside has to be read before the
                  button, which a section further up would not get. */}
              {ssh ? (
                <div data-testid="firewall-shell-access">
                  <Disclosure
                    title="Support access"
                    meta={ssh.active?.status === "open" ? "Open · somebody at ControlClaw can get in" : "Closed · nobody at ControlClaw can get in"}
                  >
                    <div className="flex flex-col gap-3">
                      <p className="m-0 max-w-[72ch] text-[12.5px] text-ink-2">
                        Nobody at ControlClaw can get into your firewall unless you let them in. You choose for how long, confirm with a code,
                        and access closes by itself.
                      </p>
                      <SupportAccessPanel initial={ssh} live={live} />
                    </div>
                  </Disclosure>
                </div>
              ) : null}

              {/* The encrypted disk. Before Advanced on purpose: this is the box the console tells an
                  owner to open first — every agent follows from its tang within the minute — so somebody
                  arriving here with a locked organisation should meet it before the machine details. */}
              {disk && vmId ? (
                <div id="disk" className="scroll-mt-4" data-testid="firewall-disk">
                  <Disclosure title="Encrypted disk" meta={diskLocked ? "Locked · needs you" : "Your agents hold the key, not ControlClaw"} defaultOpen={diskLocked}>
                    <p className="mt-0 mb-3 max-w-[70ch] text-[13px] text-ink-2">
                      Your channel tokens, your model keys and the certificate authority your agents trust are stored in an encrypted container
                      on this box. Your agents hold the key, not ControlClaw.
                    </p>
                    <DiskEncryptionPanel initial={disk} vmId={vmId} live={live} />
                  </Disclosure>
                </div>
              ) : null}
            </>
          ) : null,
          afterAdvanced:
            view.canManage && live ? (
              <div>
                <AutoUpdatesPanel />
              </div>
            ) : null,
        };
      }}
    />
  );
}
