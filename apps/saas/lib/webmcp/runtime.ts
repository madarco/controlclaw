import type { WebModelContextInitOptions } from "@mcp-b/global";

// Capture before MCP-B wraps the API; the wrapper alone cannot tell us whether
// its underlying implementation is native. Preserve this through Strict Mode.
let nativeAvailable: boolean | undefined;
export function hasNativeWebMcp() {
  return nativeAvailable === true;
}

/** Configure before the side-effect import: embedded parents must never control this session. */
export async function loadWebMcpBridge(
  load: () => Promise<unknown> = () => import("@mcp-b/global"),
) {
  if (nativeAvailable === undefined && typeof document !== "undefined") {
    const context = document.modelContext ?? navigator.modelContext;
    nativeAvailable =
      !!context &&
      !("__isWebMCPPolyfill" in context) &&
      !("__isBrowserMcpServer" in context) &&
      !("listTools" in context);
  }
  const options: WebModelContextInitOptions = {
    transport: {
      iframeServer: false,
      tabServer: { allowedOrigins: [window.location.origin] },
    },
  };
  window.__webModelContextOptions = options;
  await load();
}
