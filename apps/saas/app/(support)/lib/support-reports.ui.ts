import type { SupportReportSeverity, SupportReportStatus } from "@/lib/db/schema/support";

/** Pill tones for a report's status and severity, shared by the console and the admin panel. */
export function statusTone(status: SupportReportStatus): "allow" | "ask" | "block" | "muted" {
  switch (status) {
    case "fixed":
      return "allow";
    case "open":
      return "ask";
    case "acknowledged":
    case "in_progress":
      return "ask";
    case "wont_fix":
    case "closed":
      return "muted";
  }
}

export function severityTone(severity: SupportReportSeverity): "block" | "ask" | "muted" {
  return severity === "high" ? "block" : severity === "normal" ? "ask" : "muted";
}

export const SEVERITY_LABEL: Record<SupportReportSeverity, string> = { low: "Low", normal: "Normal", high: "High" };
