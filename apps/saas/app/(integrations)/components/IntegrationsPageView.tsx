"use client";

import type { ComponentProps } from "react";
import { Sec } from "@controlclaw/console-ui/kit/console-ui";
import { IntegrationsPageView as SharedIntegrationsPageView } from "@controlclaw/console-ui/firewall/integrations";
import { PhoneCard, phoneConnected } from "@/app/(phone)/components/PhoneCard";
import { AgentMailCard, agentMailConnected } from "@/app/(agentmail)/components/AgentMailCard";
import { GoogleIntegrationCard, googleConnected } from "@/app/(google)/components/GoogleIntegrationCard";
import { DriveFoldersCard, driveConnected } from "@/app/(drive)/components/DriveFoldersCard";
import type { DriveView } from "@/app/(drive)/lib/drive.schema";
import type { GoogleView } from "@/app/(google)/lib/google.schema";

/**
 * The shared Integrations page with ControlClaw's own integrations first: Google, Drive folders,
 * AgentMail and Phone.
 */
export function IntegrationsPageView({
  drive,
  google,
  mail,
  phone,
  ...props
}: Omit<ComponentProps<typeof SharedIntegrationsPageView>, "official"> & {
  drive: DriveView;
  google: GoogleView;
  mail: ComponentProps<typeof AgentMailCard>["mail"];
  phone: ComponentProps<typeof PhoneCard>["phone"];
}) {
  // The same tests the cards use for their Connected pill.
  const connected = [googleConnected(google), driveConnected(drive), agentMailConnected(mail), phoneConnected(phone)].filter(Boolean).length;

  return (
    <SharedIntegrationsPageView
      {...props}
      official={
        // Google leads: it is the one every organization sets up. Drive folders sit next to it as
        // their own integration, because they never need the Google account.
        <Sec
          data-tour="integrations-official"
          title="Official"
          sub="Built and maintained by ControlClaw."
          right={
            <span className="text-[12.5px] whitespace-nowrap text-ink-2" data-testid="integrations-official-count">
              {connected} of 4 connected
            </span>
          }
        >
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3.5 lg:grid-cols-2" data-testid="google-integrations">
            <GoogleIntegrationCard google={google} />
            <DriveFoldersCard drive={drive} />
            <AgentMailCard mail={mail} />
            <PhoneCard phone={phone} />
          </div>
        </Sec>
      }
    />
  );
}
