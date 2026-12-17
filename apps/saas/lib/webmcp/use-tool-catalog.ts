"use client";

import { useEffect, useState } from "react";
import { WEBMCP_READY } from "./WebMcpRuntime";
import { hasNativeWebMcp } from "./runtime";
import { toolDescriptor, type ToolDescriptor } from "./panel";

export type ToolCatalog = {
  status: "loading" | "ready" | "unavailable" | "error";
  runtime: "native" | "polyfill" | null;
  tools: ToolDescriptor[];
};

export function useToolCatalog(open: boolean): ToolCatalog {
  const [catalog, setCatalog] = useState<ToolCatalog>({
    status: "loading",
    runtime: null,
    tools: [],
  });
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    let revision = 0;
    let pending = false;
    let observed: typeof document.modelContext;
    const refresh = async () => {
      const current = ++revision;
      pending = true;
      const context = document.modelContext ?? navigator.modelContext;
      if (context !== observed) {
        observed?.removeEventListener("toolchange", onChange);
        observed = context;
        observed?.addEventListener("toolchange", onChange);
      }
      const runtime = context
        ? hasNativeWebMcp()
          ? "native"
          : "polyfill"
        : null;
      if (!context) {
        pending = false;
        setCatalog({ status: "unavailable", runtime, tools: [] });
        return;
      }
      try {
        const tools = (await context.getTools()).map(toolDescriptor);
        if (
          !disposed &&
          current === revision &&
          context === (document.modelContext ?? navigator.modelContext)
        )
          setCatalog({ status: "ready", runtime, tools });
      } catch {
        if (!disposed && current === revision)
          setCatalog({ status: "error", runtime, tools: [] });
      } finally {
        if (current === revision) pending = false;
      }
    };
    function onChange() {
      void refresh();
    }
    onChange();
    window.addEventListener(WEBMCP_READY, onChange);
    // Also detects context replacement and runtimes that omit toolchange events.
    const timer = window.setInterval(() => {
      if (!pending) onChange();
    }, 1500);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener(WEBMCP_READY, onChange);
      observed?.removeEventListener("toolchange", onChange);
    };
  }, [open]);
  return catalog;
}
