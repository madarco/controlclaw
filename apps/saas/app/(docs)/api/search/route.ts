import { createFromSource } from "fumadocs-core/search/server";
import { DOCS_ENABLED } from "@/lib/docs-enabled";
import { source } from "@/lib/source";

/**
 * The docs search (the ⌘K dialog on /docs): Fumadocs' built-in Orama index over content/docs.
 * Public, read-only, and only the published docs; a 404 while the docs are switched off.
 */
const server = createFromSource(source, { language: "english" });

export async function GET(request: Request) {
  if (!DOCS_ENABLED) return new Response(null, { status: 404 });
  return server.GET(request);
}
