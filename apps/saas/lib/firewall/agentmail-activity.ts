// The console's copy of a shape the firewall uses, moved here from the retired TS firewall
// agent. The firewall's own is rust/bins/mitm-agent/src/core/activity_sanitize.rs: change both together.
/** Applied before shipping, and again at ingest for older proxy bundles. Mail content is never telemetry. */
export function sanitizeAgentMailActivity<T>(raw: T): T {
  if (!raw || typeof raw !== "object") return raw;
  const r = raw as Record<string, unknown>;
  if (r.host !== "api.agentmail.to" && r.host !== "ws.agentmail.to") return raw;
  const resources = new Set([
    "v0",
    "inboxes",
    "messages",
    "threads",
    "drafts",
    "attachments",
    "send",
    "reply",
    "reply-all",
    "forward",
    "raw",
    "api-keys",
    "organizations",
  ]);
  const path =
    typeof r.path === "string"
      ? r.path
          .split("?")[0]
          .split("/")
          .map((p) => (!p || resources.has(p) ? p : "{id}"))
          .join("/")
      : undefined;
  const safe = Object.fromEntries(
    [
      "source",
      "flow_id",
      "ts",
      "vm_id",
      "host",
      "port",
      "effect",
      "status",
      "duration_ms",
      "bytes_in",
      "bytes_out",
      // The email rules' fixed words (`sent`, `not_allowed`, …), for the per-rule counts
      // (docs/plans/rule-metrics.md). Never an address.
      "email",
      "email_reason",
      "rule_id",
    ].flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]])),
  );
  return {
    ...safe,
    method: [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "HEAD",
      "OPTIONS",
    ].includes(String(r.method))
      ? r.method
      : null,
    path,
    // A send the email rules refused or asked about keeps their label; the rest is AgentMail's.
    rule: r.rule === "email" ? "email" : "agentmail",
    ...(r.error ? { error: "AgentMail request failed" } : {}),
  } as T;
}
