"use client";

import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";

/** What the probe found: still asking, the browser opened the name, or it could not. */
export type PagesTrust = "checking" | "trusted" | "untrusted";

/**
 * Whether this browser trusts the console's pages CA, asked of an agent's own `.localhost` name
 * (docs/features/docker-agents.md, "A console with nothing public"). A `no-cors` request settles
 * with any HTTP answer, a redirect or a 401 included, once TLS worked; it fails when the browser
 * refused the certificate (or nothing answered). No credentials go with it.
 */
export async function probePagesTrust(host: string, f: typeof fetch = fetch): Promise<Exclude<PagesTrust, "checking">> {
  try {
    await f(`https://${host}/__cc/trust-check`, { mode: "no-cors", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8000) });
    return "trusted";
  } catch {
    return "untrusted";
  }
}

/**
 * The notice when this browser cannot open an agent's `.localhost` pages: the one command, the CA
 * file, Firefox's own list; and, with Remote access on, the agent's `ts.net` address, which needs no
 * CA. Nothing at all once the browser opened the name. `demo` shows a state and asks nothing.
 */
export function PagesTrustCheck({ host, tailnetUrl, demo }: { host: string; tailnetUrl?: string | null; demo?: PagesTrust }) {
  const [trust, setTrust] = useState<PagesTrust>(demo ?? "checking");
  useEffect(() => {
    if (demo) return;
    let live = true;
    void probePagesTrust(host).then((t) => live && setTrust(t));
    return () => {
      live = false;
    };
  }, [host, demo]);

  if (trust !== "untrusted") return null;
  return (
    <div className="mx-auto mb-4 flex max-w-5xl gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="pages-trust">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 space-y-1">
        {tailnetUrl ? (
          <p>
            This browser could not open <span className="break-all font-mono">https://{host}</span>. Open the agent at{" "}
            <a className="break-all font-mono underline" href={tailnetUrl} target="_blank" rel="noreferrer">
              {tailnetUrl}
            </a>{" "}
            instead: its certificate needs nothing on this machine.
          </p>
        ) : (
          <p>
            This browser could not open <span className="break-all font-mono">https://{host}</span>, so Chat, Screen and Files will not
            open. If the agent is running, the browser does not trust the console&apos;s certificate authority yet. On this machine, run:
          </p>
        )}
        {!tailnetUrl && <pre className="overflow-x-auto rounded-lg bg-bg-2 p-2 font-mono text-xs text-ink">controlclaw console trust-ca</pre>}
        <p>
          {tailnetUrl ? "Or trust the console's certificate authority on this machine: controlclaw console trust-ca, or " : "Or "}
          <a className="underline" href="/api/self-hosted/pages-ca">
            download it
          </a>{" "}
          and add it yourself. Firefox keeps its own list: Settings, Privacy &amp; Security, Certificates, View Certificates,
          Authorities, Import. Restart the browser after.
        </p>
      </div>
    </div>
  );
}
