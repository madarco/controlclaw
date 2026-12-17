"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

/** "Copy as Markdown" above a docs page: the page's source, with its title, to the clipboard. */
export function CopyMarkdownButton({ markdown }: { markdown: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(markdown);
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        } catch {
          // The clipboard can be refused (no permission, an insecure origin); nothing to show.
        }
      }}
    >
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      {copied ? "Copied" : "Copy as Markdown"}
    </button>
  );
}
