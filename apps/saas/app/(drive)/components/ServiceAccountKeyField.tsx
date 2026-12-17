"use client";

import { useState } from "react";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { CopyButton } from "@/components/ui/copy-button";
import { Disclosure } from "@/app/(dashboard)/components/console-ui";
import { JsonFileDrop, readFileText, UNREADABLE_FILE, type JsonFileNote } from "@/components/JsonFileDrop";
import { OAUTH_CLIENT_FILE_MESSAGE, parseServiceAccountKey } from "../lib/drive.schema";

/**
 * The service-account key, as a file. The person drops the `.json` the Cloud console downloaded, or
 * picks it; the browser reads it and puts the text in `value`, which is the same string the paste box
 * holds. So a dropped key and a pasted key reach `drive.connect` the same way, and nothing is
 * uploaded on its own.
 *
 * A file that is not a service-account key is refused before it touches `value`, with the reason.
 * The likeliest wrong file is the OAuth client JSON, which belongs to the Google account
 * integration, so that one gets a link there.
 *
 * Pasting is still possible, folded away under "Paste the key instead".
 */
export function ServiceAccountKeyField({
  value,
  onChange,
  initialNote = null,
  initialPasteOpen = false,
}: {
  value: string;
  onChange: (key: string) => void;
  /** Demo pages pass what a drop would have said, so each outcome can be shown without a drop. */
  initialNote?: JsonFileNote | null;
  initialPasteOpen?: boolean;
}) {
  const [note, setNote] = useState<JsonFileNote | null>(initialNote);

  const parsed = value.trim() ? parseServiceAccountKey(value) : null;
  const pasteError = typeof parsed === "string" ? parsed : null;
  const email = parsed && typeof parsed !== "string" ? parsed.clientEmail : null;

  const readFile = async (file: File | null | undefined) => {
    if (!file) return;
    const text = await readFileText(file);
    if (text === null) {
      setNote({ tone: "bad", text: UNREADABLE_FILE });
      return;
    }
    const result = parseServiceAccountKey(text);
    if (typeof result === "string") {
      // Clear whatever an earlier drop or paste left, so the dialog never shows "refused" next to
      // the previous key's address with Connect still on.
      onChange("");
      setNote({ tone: "bad", text: describeRefusal(file.name, result) });
      return;
    }
    onChange(text.trim());
    setNote({ tone: "ok", text: `Read ${file.name}. It is a service account key.` });
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3" data-testid="drive-key-field">
      <JsonFileDrop
        testId="drive-key-file"
        title="Drop the service account key (.json) here"
        hint="The file the Keys tab downloaded. Your browser reads it here and sends it to your firewall. ControlClaw never stores it."
        note={note}
        onFile={readFile}
      />

      {email ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-1.5 rounded-xl border border-allow-border bg-allow-soft px-3 py-2.5" data-testid="drive-key-account">
          <div className="flex items-center gap-1.5 text-[13px] text-allow-fg">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            Share your folders in Drive with this address:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-[12.5px] text-ink" data-testid="drive-key-email">
              {email}
            </code>
            <CopyButton value={email} toastMessage="Address copied" className="shrink-0" data-testid="drive-key-copy" />
          </div>
        </div>
      ) : null}

      <Disclosure title="Paste the key instead" meta="The whole file, braces included" defaultOpen={initialPasteOpen} data-testid="drive-key-paste">
        <Textarea
          id="drive-key"
          aria-label="Service account key (JSON)"
          data-testid="drive-key-input"
          className="h-32 font-mono text-[12px]"
          placeholder={'{\n  "type": "service_account",\n  "project_id": "…",\n  "client_email": "…",\n  "private_key": "-----BEGIN PRIVATE KEY-----…"\n}'}
          value={value}
          onChange={(e) => {
            setNote(null);
            onChange(e.target.value);
          }}
          spellCheck={false}
        />
        {pasteError ? (
          <p className="mt-1 text-[13px] text-block" data-testid="drive-key-error">
            {pasteError}
          </p>
        ) : null}
      </Disclosure>
    </div>
  );
}

/** Why a dropped file was refused. The OAuth client file gets a link to the integration it is for. */
export function describeRefusal(fileName: string, reason: string): React.ReactNode {
  if (reason === OAUTH_CLIENT_FILE_MESSAGE) {
    return (
      <>
        {fileName}: {reason}{" "}
        <Link href="/dashboard/integrations/google" className="font-medium underline" data-testid="drive-key-to-google">
          Set up the Google account →
        </Link>
      </>
    );
  }
  return `${fileName}: ${reason}`;
}
