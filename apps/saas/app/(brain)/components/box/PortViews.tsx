"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Loader2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { BrainApi, ImportStatus } from "./brain-api";

const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

/** Export: the whole brain as a zip of Markdown, one file per page, folders by kind. */
export function ExportView({ api }: { api: BrainApi }) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      // A one-time link: the download itself is the browser's, so a large brain is never held in this page.
      const { url } = await api.startExport();
      location.assign(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The export did not start.");
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="max-w-[640px] space-y-4 text-[13.5px] text-ink">
      <p>Download everything in the brain as a zip of Markdown files: one file per page, in folders such as people/ and companies/, with each page&rsquo;s details at the top.</p>
      <p className="text-ink-2">The zip goes straight from the brain to this browser. It does not pass through ControlClaw. A large brain can take a minute before the download starts.</p>
      <Button onClick={() => void start()} disabled={starting} data-testid="brain-export">
        {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Download the brain
      </Button>
      {error ? <p className="text-block" data-testid="brain-export-error">{error}</p> : null}
    </div>
  );
}

/**
 * Import: a zip of Markdown (an Obsidian vault, a Notion export) into the brain, with the upload's
 * progress and then GBrain's. The import goes on if this page is closed; coming back shows where it is.
 */
export function ImportView({ api, maxBytes }: { api: BrainApi; maxBytes: number }) {
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [uploading, setUploading] = useState<{ sent: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const poll = useCallback(async () => {
    try {
      setStatus(await api.importStatus());
    } catch {
      /* the next poll tries again */
    }
  }, [api]);
  useEffect(() => {
    void poll();
  }, [poll]);
  useEffect(() => {
    if (status?.state !== "running") return;
    const t = setInterval(() => void poll(), 2000);
    return () => clearInterval(t);
  }, [status?.state, poll]);

  const start = async (file: File) => {
    setError(null);
    if (file.size > maxBytes) {
      setError(`That zip is ${mb(file.size)}. The limit is ${mb(maxBytes)}: split it and import the parts one at a time.`);
      return;
    }
    setUploading({ sent: 0, total: file.size });
    try {
      setStatus(await api.importZip(file, (sent, total) => setUploading({ sent, total })));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The upload did not finish.");
    } finally {
      setUploading(null);
      if (input.current) input.current.value = "";
    }
  };

  const running = status?.state === "running";
  const p = status?.progress;
  return (
    <div className="max-w-[640px] space-y-4 text-[13.5px] text-ink">
      <p>Add pages from a zip of Markdown files, such as an Obsidian vault or a Notion export (choose Markdown when you export from Notion). Folders become part of each page&rsquo;s name, and pictures and other files are left out.</p>
      <p className="text-ink-2">
        Up to {mb(maxBytes)} per zip. Importing again updates the pages it added before. Making the new pages searchable by meaning uses your included AI: about 5 cents for 1,000 pages.
      </p>

      <input
        ref={input}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        data-testid="brain-import-file"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void start(f);
        }}
      />
      <Button onClick={() => input.current?.click()} disabled={running || uploading !== null} data-testid="brain-import-choose">
        <Upload className="h-4 w-4" /> Choose a zip
      </Button>

      {error ? <p className="text-block" data-testid="brain-import-error">{error}</p> : null}

      {uploading ? (
        <div className="space-y-1.5" data-testid="brain-import-uploading">
          <Progress value={uploading.total ? (uploading.sent / uploading.total) * 100 : 0} />
          <p className="text-[12.5px] text-ink-2">
            Uploading {mb(uploading.sent)} of {mb(uploading.total)}
          </p>
        </div>
      ) : null}

      {running ? (
        <div className="space-y-1.5 rounded-xl border border-line p-4" data-testid="brain-import-running">
          <Progress value={p?.total ? ((p.done ?? 0) / p.total) * 100 : 0} />
          <p className="flex items-center gap-2 text-[12.5px] text-ink-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {p?.step === "importing" && p.total ? `Imported ${p.done ?? 0} of ${p.total} pages` : "Reading the zip"}
          </p>
        </div>
      ) : null}

      {status?.state === "done" && status.result ? (
        <p className="flex items-start gap-2 rounded-xl border border-line p-4" data-testid="brain-import-done">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-allow" />
          <span>
            Imported {status.result.imported ?? 0} pages
            {status.result.skipped ? `, ${status.result.skipped} unchanged` : ""}
            {status.result.errors ? `, ${status.result.errors} could not be read` : ""}.{" "}
            <a href="/__cc/brain" className="text-brand-ink underline">
              See the pages
            </a>
          </span>
        </p>
      ) : null}
      {status?.state === "failed" ? (
        <p className="rounded-xl border border-block-border bg-block-soft p-4 text-block" data-testid="brain-import-failed">
          {status.error}
        </p>
      ) : null}
    </div>
  );
}
