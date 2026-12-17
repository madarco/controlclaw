/**
 * The brain's own pages as the brain serves them, at `https://<brain>/__cc/brain`,
 * `/__cc/brain/lately`, `/ask`, `/import` and `/export` (rust/bins/vm-agent/src/gbrain/pages).
 *
 * What a brain holds stays on it: these pages read it with the session an owner or admin got from
 * the Brain page's Pages button, and ControlClaw's servers are never on the path. Bundled with the
 * file explorer by `scripts/build-box-files.mjs`.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrainPagesApp, type BrainView } from "../components/box/BrainPagesApp";
import { brainApi } from "../components/box/brain-api";
import "../../(files)/box/box.css";

const VIEWS: BrainView[] = ["pages", "lately", "ask", "import", "export"];

function data(): { view: BrainView; importMaxBytes: number } {
  try {
    const v = JSON.parse(document.getElementById("cc-brain")?.textContent ?? "{}") as { view?: string; importMaxBytes?: number };
    return {
      view: VIEWS.includes(v.view as BrainView) ? (v.view as BrainView) : "pages",
      importMaxBytes: typeof v.importMaxBytes === "number" ? v.importMaxBytes : 100 * 1024 * 1024,
    };
  } catch {
    return { view: "pages", importMaxBytes: 100 * 1024 * 1024 };
  }
}

const d = data();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrainPagesApp view={d.view} api={brainApi} importMaxBytes={d.importMaxBytes} />
  </StrictMode>,
);
