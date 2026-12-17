/**
 * The file explorer as a page the box serves itself, at `https://<handle>.<domain>/__cc/files`.
 *
 * Why the box serves it. The console's explorer reads the box from the console's own page with the
 * box's session cookie. That only works while the box and the console are one *site*; a box under
 * `ccl.bot` is not (docs/plans/browser-enrollment.md §9), so the browser does not send the cookie
 * and the box refuses the request. Served from the box, every request is same-origin.
 *
 * The same `FilesExplorer` the console renders (in `FilesBoxPage`, with the page's title), bundled by `scripts/build-box-files.mjs` into
 * `apps/saas/dist-box/files-ui/`. The vm-agent writes what the page needs to know into
 * `#cc-files` (`rust/bins/vm-agent/src/boxside/access.rs`): who may write, the agent's name, and
 * where the console is. Nothing else is read from the server.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { FilesBoxPage } from "../components/FilesBoxPage";
import { templateReviewLoader } from "../components/TemplateReview";
import { httpFileSource } from "../lib/files";
import "./box.css";

type PageData = { canWrite: boolean; agentName: string; consoleUrl: string | null };

function readData(): PageData {
  try {
    const raw = JSON.parse(document.getElementById("cc-files")?.textContent ?? "{}") as Partial<PageData>;
    return { canWrite: raw.canWrite === true, agentName: raw.agentName || "your agent", consoleUrl: raw.consoleUrl ?? null };
  } catch {
    return { canWrite: false, agentName: "your agent", consoleUrl: null };
  }
}

const data = readData();
const filesBase = `${location.origin}/__cc/agent/files`;
const source = httpFileSource(filesBase);
// A pass that has expired cannot be renewed from here: a new one comes from the console's Files
// button, which mints a ticket for this box.
const reopen = data.consoleUrl ? () => location.assign(data.consoleUrl!) : undefined;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <FilesBoxPage
      source={source}
      filesBase={filesBase}
      canWrite={data.canWrite}
      agentName={data.agentName}
      onPair={reopen}
      loadReview={templateReviewLoader(filesBase)}
    />
    <Toaster theme="system" />
  </StrictMode>,
);
