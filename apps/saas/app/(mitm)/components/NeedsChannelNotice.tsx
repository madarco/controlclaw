"use client";

import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import { CODE_RECIPIENTS_ANCHOR, CODE_RECIPIENTS_HREF, CODE_RECIPIENTS_PATH } from "../lib/no-recipients";

/**
 * A change that needs a confirmation code, on an organization where nobody gets codes yet: what was
 * left out or refused, and the link to "Who gets confirmation codes" on the Firewall page, which
 * links on to connecting a channel.
 */
export function NeedsChannelNotice({
  title,
  body,
  link = "Set who gets codes",
  testId,
  onNavigate,
}: {
  title?: string | null;
  body: string;
  link?: string;
  testId?: string;
  /** Called when the link is followed, e.g. to close the dialog the notice sits in. */
  onNavigate?: () => void;
}) {
  return (
    <div className="flex gap-2 rounded-[10px] border border-ask-border bg-ask-soft px-3 py-2.5 text-[13px] text-ask-fg" role="status" data-testid={testId}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0">
        {title ? <div className="font-semibold">{title}</div> : null}
        <p className="m-0">
          {body}{" "}
          <Link
            href={CODE_RECIPIENTS_HREF}
            onClick={(e) => {
              // Already on the Firewall page (the automatic updates switch is there): the router does
              // not fire `hashchange`, which is what moves the page to its Confirmation codes tab.
              if (window.location.pathname === CODE_RECIPIENTS_PATH) {
                e.preventDefault();
                window.location.hash = CODE_RECIPIENTS_ANCHOR;
              }
              onNavigate?.();
            }}
            // One line: a link broken over two lines is easy to miss with a thumb.
            className="font-semibold whitespace-nowrap underline underline-offset-[3px]"
            data-testid={testId ? `${testId}-link` : undefined}>
            {link}
          </Link>
        </p>
      </div>
    </div>
  );
}
