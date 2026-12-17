"use client";

import { useEffect, type DependencyList } from "react";
import { WEBMCP_READY, webMcpReady } from "./WebMcpRuntime";
import { registerTools } from "./register";
import type { WebMcpTool } from "./types";

export function useWebMcpTools(
  tools: () => WebMcpTool[],
  deps: DependencyList,
) {
  useEffect(() => {
    const controller = new AbortController();
    let registered = false;
    const register = () => {
      if (
        !webMcpReady() ||
        registered ||
        controller.signal.aborted ||
        !(document.modelContext ?? navigator.modelContext)
      )
        return;
      registered = true;
      void registerTools(tools(), controller.signal).catch(() => {
        // Roll back partial registration, including a Strict Mode mount that was replaced.
        controller.abort();
      });
    };
    window.addEventListener(WEBMCP_READY, register);
    register();
    return () => {
      window.removeEventListener(WEBMCP_READY, register);
      controller.abort();
    };
    // The caller lists every state value captured by its tool factory.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
