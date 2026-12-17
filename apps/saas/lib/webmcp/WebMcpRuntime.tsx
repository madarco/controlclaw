"use client";

import { useEffect } from "react";
import { loadWebMcpBridge } from "./runtime";
let ready = false;
export function webMcpReady() {
  return ready;
}

export const WEBMCP_READY = "controlclaw:webmcp-ready";

export function WebMcpRuntime() {
  useEffect(() => {
    void loadWebMcpBridge()
      .then(() => {
        ready = true;
        window.dispatchEvent(new Event(WEBMCP_READY));
      })
      .catch(() => {
        // Native registration remains usable if loading the optional bridge fails.
        ready = true;
        window.dispatchEvent(new Event(WEBMCP_READY));
      });
  }, []);
  return null;
}
