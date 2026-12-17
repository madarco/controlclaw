"use client";

import { SCOPE_WRITE } from "@/lib/mcp/scopes";
import { ConsentCard, type ConsentCardProps } from "../../components/ConsentCard";
import { continueOAuth } from "../../lib/oauth-flow";

export function ConsentFlow(props: Omit<ConsentCardProps, "onDecision"> & { requestedScopes: string[] }) {
  const { requestedScopes, ...card } = props;
  return (
    <ConsentCard
      {...card}
      onDecision={async (accept, write) => {
        // Only scopes the client asked for; `cc:write` only when the box was ticked.
        const scope = requestedScopes.filter((s) => s !== SCOPE_WRITE || write).join(" ");
        await continueOAuth("/oauth2/consent", accept ? { accept, scope } : { accept });
      }}
    />
  );
}
