"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  Check,
  Copy,
  ExternalLink,
  PlugZap,
  Search,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { CodeField } from "@/app/(dashboard)/components/console-ui";
import { groupTools, toolDescriptor, toolIsReadOnly } from "@/lib/webmcp/panel";
import { DOCS_ENABLED } from "@/lib/docs-enabled";
import {
  useToolCatalog,
  type ToolCatalog,
} from "@/lib/webmcp/use-tool-catalog";

const chromeFlag = "chrome://flags/#enable-webmcp-testing";

/**
 * The hosted MCP server (docs/features/mcp.md). In production `NEXT_PUBLIC_APP_URL` and
 * `BETTER_AUTH_URL` are both https://controlclaw.com, so this matches `mcpResource()`.
 */
function mcpServerUrl(): string {
  const origin =
    process.env.NEXT_PUBLIC_APP_URL ||
    (typeof window === "undefined" ? "" : window.location.origin);
  return `${origin.replace(/\/$/, "")}/api/mcp`;
}

/** Apps like Claude Desktop use the hosted MCP server, not WebMCP. */
function HostedMcpNote({ signedIn }: { signedIn: boolean }) {
  return (
    <section
      className="mt-4 rounded-xl border border-line bg-surface p-3 text-xs leading-relaxed text-ink-2"
      data-testid="webmcp-hosted-mcp"
    >
      <p>
        Claude Desktop, claude.ai and Claude Code can connect to ControlClaw
        directly. Add this MCP server URL:
      </p>
      <CodeField text={mcpServerUrl()} className="mt-2" />
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {DOCS_ENABLED ? (
          <a
            href="/docs/mcp"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium text-brand-ink hover:underline"
          >
            How to connect an app
            <ArrowUpRight className="size-3" />
          </a>
        ) : null}
        {signedIn ? (
          <Link
            href="/dashboard/devices#apps"
            className="font-medium text-brand-ink hover:underline"
          >
            Manage connected apps
          </Link>
        ) : null}
      </div>
    </section>
  );
}

function CopyButton({
  value,
  label,
  children,
}: {
  value: string;
  label: string;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <span className="inline-flex shrink-0 flex-col items-end">
      <button
        type="button"
        aria-label={copied ? `${label}: copied` : label}
        title={label}
        className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-2 text-xs text-ink-2 hover:bg-bg-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
        onBlur={() => setCopied(false)}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setFailed(false);
          } catch {
            setFailed(true);
            setCopied(false);
          }
        }}
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
        {children}
      </button>
      <span
        role="status"
        className={failed ? "mt-1 text-xs text-block" : "sr-only"}
      >
        {failed
          ? "Copy failed. Try again."
          : copied
            ? "Copied to clipboard"
            : ""}
      </span>
    </span>
  );
}

/** Shared with the demo so unavailable, error and long-content states stay reviewable. */
export function WebMcpPanelContent({
  catalog,
  signedIn = true,
}: {
  catalog: ToolCatalog;
  /** False on the public home page: the Devices page needs a session. */
  signedIn?: boolean;
}) {
  const [query, setQuery] = useState("");
  const groups = groupTools(catalog.tools, query);
  const shown = groups.reduce((total, [, tools]) => total + tools.length, 0);
  return (
    <>
      <SheetHeader className="px-5 pb-0 pt-6 pr-12">
        <div className="mb-2 flex items-center gap-2 text-brand-ink">
          <PlugZap className="size-5" />
          <span className="text-xs font-semibold uppercase tracking-widest">
            Agent access
          </span>
        </div>
        <SheetTitle className="text-xl tracking-tight text-ink">
          WebMCP tools
        </SheetTitle>
        <SheetDescription className="leading-relaxed text-ink-2">
          WebMCP lets a browser agent use tools provided by this page. In the
          console, tools use your signed-in permissions.
        </SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-6">
        <HostedMcpNote signedIn={signedIn} />
        <section className="my-4 rounded-xl border border-line bg-bg-2 p-4 text-sm">
          <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
            <span
              className={`size-2 rounded-full ${catalog.runtime ? "bg-allow" : "bg-ink-3"}`}
            />
            {catalog.status === "loading"
              ? "Checking browser…"
              : catalog.runtime === "native"
                ? "Native WebMCP available"
                : catalog.runtime === "polyfill"
                  ? "Available via MCP-B polyfill"
                  : "WebMCP unavailable"}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            {catalog.runtime === "native"
              ? "Your browser exposes WebMCP. MCP-B also bridges it to compatible agents."
              : catalog.runtime === "polyfill"
                ? "This page supplies WebMCP through MCP-B. Native browser support is not required."
                : "Use a supported browser on HTTPS or localhost, then reload."}
          </p>
          <h3 className="mt-4 font-medium text-ink">Connect an agent</h3>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            Install the{" "}
            <a
              href="https://chromewebstore.google.com/detail/rook/opojeelojlkcinlhkbahpcekdolfjmhi"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-brand-ink underline underline-offset-2"
            >
              MCP-B extension, Rook
              <ExternalLink className="size-3" />
            </a>
            , reload this page, and connect your agent through the extension.
          </p>
          <p className="mt-3 text-xs leading-relaxed text-ink-2">
            For native Chrome support, paste this flag into the address bar,
            enable it, and relaunch Chrome.
          </p>
          <div className="mt-2 flex items-start gap-2">
            <code className="min-w-0 flex-1 break-all text-xs leading-5 text-ink">
              {chromeFlag}
            </code>
            <CopyButton value={chromeFlag} label="Copy Chrome flag" />
          </div>
        </section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-ink">
            Tools on this page{" "}
            <span className="ml-1 font-normal text-ink-2">
              {catalog.tools.length}
            </span>
          </h3>
          {catalog.status === "ready" && (
            <CopyButton
              value={JSON.stringify(catalog.tools.map(toolDescriptor), null, 2)}
              label="Copy all tools as JSON"
            >
              Copy all as JSON
            </CopyButton>
          )}
        </div>
        <label className="mb-4 flex items-center gap-2 rounded-lg border border-line bg-surface px-3 focus-within:ring-2 focus-within:ring-brand">
          <Search className="size-4 shrink-0 text-ink-3" />
          <input
            aria-label="Search tools"
            placeholder="Search tools or areas…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-10 min-w-0 w-full bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          />
        </label>
        <p className="mb-4 text-xs text-ink-2">
          Inspect and copy tools here. Your connected agent runs them.
        </p>
        {catalog.status !== "ready" ? (
          <p
            role="status"
            className="rounded-xl border border-dashed border-line p-5 text-sm text-ink-2"
          >
            {catalog.status === "loading"
              ? "Loading registered tools…"
              : catalog.status === "error"
                ? "Could not read the tool list. Retrying automatically…"
                : "The tool list will appear when WebMCP is available."}
          </p>
        ) : !shown ? (
          <p
            role="status"
            className="rounded-xl border border-dashed border-line p-5 text-sm text-ink-2"
          >
            {catalog.tools.length
              ? "No tools match your search."
              : "No tools are registered on this page."}
          </p>
        ) : (
          groups.map(([area, tools]) => (
            <section key={area} className="mb-5">
              <h4 className="mb-2 text-xs font-medium text-ink-2">
                {area} <span className="ml-1 text-ink-3">{tools.length}</span>
              </h4>
              <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
                {tools.map((tool) => (
                  <li key={tool.name} className="p-3.5">
                    <div className="flex items-start gap-2">
                      <code className="min-w-0 flex-1 break-all text-[13px] font-medium leading-6 text-ink">
                        {tool.name}
                      </code>
                      <CopyButton
                        value={tool.name}
                        label={`Copy ${tool.name}`}
                      />
                    </div>
                    <p className="mt-1 break-words text-xs leading-relaxed text-ink-2">
                      {tool.description}
                    </p>
                    <span
                      className={`mt-2 inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-medium ${toolIsReadOnly(tool) ? "border-allow/20 bg-allow/10 text-allow" : "border-ask/20 bg-ask/10 text-ask"}`}
                    >
                      {toolIsReadOnly(tool) ? "Read-only" : "Changes something"}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </>
  );
}

/**
 * The WebMCP drawer and the button that opens it. By default the button is an icon (the console
 * header); with `label` it is a text button styled by `className` (the home footer's "MCP server").
 */
export function WebMcpPanel({
  signedIn = true,
  label,
  className,
}: {
  signedIn?: boolean;
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const catalog = useToolCatalog(open);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        {label ? (
          <button type="button" className={className}>
            {label}
          </button>
        ) : (
          <button
            type="button"
            aria-label="Open WebMCP tools"
            title="WebMCP tools"
            className="inline-grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[9px] border border-line bg-surface text-ink-2 hover:bg-bg-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
          >
            <PlugZap className="size-4" />
          </button>
        )}
      </SheetTrigger>
      <SheetContent className="w-full gap-0 border-line bg-bg text-ink sm:max-w-[480px]">
        <WebMcpPanelContent catalog={catalog} signedIn={signedIn} />
      </SheetContent>
    </Sheet>
  );
}
