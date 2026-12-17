"use client";

import { OrgPicker, type OrgPickerOption } from "../../components/OrgPicker";
import { continueOAuth } from "../../lib/oauth-flow";

export function OrgPickerFlow({ organizations }: { organizations: OrgPickerOption[] }) {
  return (
    <OrgPicker
      organizations={organizations}
      onPick={async (organizationId) => {
        // The consent is tied to the session's active organization (`consentReferenceId`).
        const response = await fetch("/api/mcp/oauth/organization", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ organizationId }),
        });
        if (!response.ok) throw new Error("Couldn’t switch organization");
        await continueOAuth("/oauth2/continue", { postLogin: true });
      }}
    />
  );
}
