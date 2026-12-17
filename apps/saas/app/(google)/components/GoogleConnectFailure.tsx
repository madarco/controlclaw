"use client";

import { AlertTriangle, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { googleConnectFailureHeadline, parseGoogleConnectError } from "../lib/google-connect-error";
import type { GoogleChangeView } from "../lib/google.schema";

/**
 * The last connection attempt, when it failed: what Google refused and the two ways out.
 *
 * It sits in step 2, where the sign-in button lives, because that is where the person looks when
 * "it didn't work". The history line under Recent changes says the same thing in Google's words;
 * this says which API to switch on, with a link to the page that does it.
 */
export function GoogleConnectFailure({ attempt, onEdit }: { attempt: GoogleChangeView; onEdit: (() => void) | null }) {
  const failure = parseGoogleConnectError(attempt.error);
  const picked = attempt.request?.services.length || null;
  const headline = googleConnectFailureHeadline(failure, picked);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 rounded-xl border border-block-border bg-block-soft px-3.5 py-3 text-[13px] text-block-fg" role="alert" data-testid="google-connect-failure">
      <div className="flex gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <div className="font-semibold" data-testid="google-connect-failure-headline">
            {headline}
          </div>
          <div className="text-[12px] opacity-80" suppressHydrationWarning>Tried {new Date(attempt.createdAt).toLocaleString()}. Nothing was connected.</div>
        </div>
      </div>

      {failure.kind === "services" ? (
        <>
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
            {failure.refusals.map((r) => (
              <li
                key={r.service}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-block-border/60 bg-surface/60 px-3 py-2"
                data-testid={`google-connect-failure-row-${r.service}`}
              >
                <div className="min-w-[12rem] flex-1 text-ink">
                  <span className="font-medium">{r.serviceName}</span>
                  <span className="text-ink-2">
                    {" "}
                    : {r.api ? <>the {r.api} isn’t turned on in your Cloud project.</> : r.reason || "Google refused it."}
                  </span>
                </div>
                {r.enableUrl ? (
                  <Button asChild size="sm" variant="outline" className="h-auto min-h-8 max-w-full shrink-0 py-1 text-left whitespace-normal">
                    <a href={r.enableUrl} target="_blank" rel="noopener noreferrer" data-testid={`google-connect-failure-enable-${r.service}`}>
                      Enable {r.api ?? "the API"} <ExternalLink className="ml-1 h-3.5 w-3.5" />
                    </a>
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="grid gap-1" data-testid="google-connect-failure-fixes">
            <div className="font-medium">Two ways to fix it:</div>
            <ul className="ml-4 list-disc space-y-0.5">
              <li>Enable {failure.refusals.length === 1 ? "that API" : "those APIs"}, wait a minute, and connect again.</li>
              <li>Or untick {names(failure.refusals.map((r) => r.serviceName))} in step 1 and connect without {failure.refusals.length === 1 ? "it" : "them"}.</li>
            </ul>
            <div className="text-[12px] opacity-80">Step 1 keeps what you picked last time. Only the client secret has to be pasted again.</div>
          </div>
        </>
      ) : failure.kind === "missing" ? (
        <div className="grid gap-1.5" data-testid="google-connect-failure-missing">
          <div className="text-ink">
            <span className="font-medium">Granted:</span> {names(failure.granted)}.
          </div>
          <div className="text-ink">
            <span className="font-medium">Missing:</span> {names(failure.missing)}.
          </div>
          <div className="text-[12px] opacity-80">
            Google lets you untick permissions on its sign-in screen. Connect again and leave every box ticked. Only the
            client secret has to be pasted again.
          </div>
        </div>
      ) : (
        <div className="grid gap-1">
          <div className="break-words whitespace-pre-wrap text-ink" data-testid="google-connect-failure-raw">
            {failure.text || "Your firewall didn’t give a reason."}
          </div>
          <div className="text-[12px] opacity-80">Check the details in step 1 and connect again. Only the client secret has to be pasted again.</div>
        </div>
      )}

      {onEdit ? (
        <div>
          <Button size="sm" variant="outline" onClick={onEdit} data-testid="google-connect-failure-edit">
            {failure.kind === "missing" ? "Connect again" : "Go to step 1"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** "Calendar", "Calendar and Contacts", "Gmail, Calendar and Contacts". */
function names(list: string[]): string {
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}
