"use client";

import { useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { formatBytes } from "../lib/files";

/**
 * Download workspace (apps/saas/docs/features/files.md#download-workspace), on the box's own Files
 * page. The dialog asks the box what the zip would hold and roughly how big it is; Download is then
 * a plain link, so the browser's own download manager streams the zip from the box and nothing is
 * held in this page's memory. The box builds the zip (rust/bins/vm-agent/src/boxside/export.rs).
 */

export type ExportPlan = {
  filename: string;
  bytes: number;
  files: number;
  memoryFiles: number;
  conversations: number;
  meetings: number;
  calls: number;
  mounts: string[];
  secrets: string[];
  busy: boolean;
};

type State = { kind: "closed" } | { kind: "loading" } | { kind: "ready"; plan: ExportPlan } | { kind: "error"; message: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export function DownloadWorkspace({ base, onPair }: { base: string; onPair?: () => void }) {
  const [state, setState] = useState<State>({ kind: "closed" });
  // Which opening the plan answer belongs to. The plan can take seconds on a big workspace; an
  // answer that arrives after Cancel (or after a newer opening) must not open the dialog again.
  const request = useRef(0);

  const open = async () => {
    const id = ++request.current;
    const settle = (next: State) => {
      if (request.current === id) setState(next);
    };
    setState({ kind: "loading" });
    try {
      const res = await fetch(`${base}/export/plan`, { credentials: "include", cache: "no-store" });
      if (res.status === 401) {
        settle({ kind: "error", message: "This browser’s pass for the agent has expired. Open the agent from the console again, then come back." });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      settle({ kind: "ready", plan: (await res.json()) as ExportPlan });
    } catch {
      settle({ kind: "error", message: "The agent didn’t answer. Check that it is running and try again." });
    }
  };

  const close = () => {
    request.current++;
    setState({ kind: "closed" });
  };

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => void open()} data-testid="download-workspace">
        <Download className="h-3.5 w-3.5" />
        Download workspace
      </Button>
      <AlertDialog open={state.kind !== "closed"} onOpenChange={(o) => !o && close()}>
        <AlertDialogContent data-testid="download-workspace-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Download workspace</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-left text-sm text-ink-2">
                {state.kind === "loading" && (
                  <p className="flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" /> Checking what is in the workspace…
                  </p>
                )}
                {state.kind === "error" && <p>{state.message}</p>}
                {state.kind === "ready" && <PlanSummary plan={state.plan} />}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{state.kind === "error" ? "Close" : "Cancel"}</AlertDialogCancel>
            {state.kind === "error" && onPair && state.message.includes("expired") && <Button onClick={onPair}>Open the agent</Button>}
            {state.kind === "ready" && !state.plan.busy && (
              <Button asChild data-testid="download-workspace-submit">
                <a href={`${base}/export`} download={state.plan.filename} onClick={() => setTimeout(close, 300)}>
                  <Download className="h-4 w-4" />
                  Download
                </a>
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function PlanSummary({ plan }: { plan: ExportPlan }) {
  return (
    <>
      <p>
        A .zip of what is in your agent, about <span className="font-medium text-ink">{formatBytes(plan.bytes)}</span> before compression. This
        browser downloads it directly from the agent.
      </p>
      <ul className="list-disc space-y-1 pl-5">
        <li>{plural(plan.files, "file")} from its workspace, including {plural(plan.memoryFiles, "memory file")}</li>
        <li>{plural(plan.conversations, "conversation")}, one readable file each</li>
        {plan.meetings > 0 && <li>{plural(plan.meetings, "meeting")} with notes and transcript</li>}
        {plan.calls > 0 && <li>{plural(plan.calls, "phone call")} with transcript</li>}
        <li>A README on what each folder is and how to use it with another assistant</li>
      </ul>
      <p>
        Not included: passwords, keys and settings, Google Drive folders
        {plan.secrets.length > 0 ? `, and ${plural(plan.secrets.length, "file")} whose name says it holds credentials` : ""}.
      </p>
      {plan.busy && <p className="font-medium text-ink">A download is already running on this agent. Try again when it has finished.</p>}
    </>
  );
}
