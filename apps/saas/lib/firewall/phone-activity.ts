// The console's copy of a shape the firewall uses, moved here from the retired TS firewall
// agent. The firewall's own is rust/bins/mitm-agent/src/core/activity_sanitize.rs: change both together.
import { speechFamily } from "@controlclaw/meetings";
/** Mask account identifiers before emitting or persisting phone display metadata. */
export function maskTwilioAccountSids(text: string): string {
  return text.replace(
    /AC[0-9a-f]{28}([0-9a-f]{4})/gi,
    (_sid, last4: string) => `AC…${last4.toLowerCase()}`,
  );
}

/** Phone command results are JSON metadata, including nested error/summary strings. */
export function maskPhoneMetadata<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(maskTwilioAccountSids(JSON.stringify(value))) as T;
}

const STREAM_RULE =
  /^phone stream: (open|close|refusal) (admission|verified|transport|completed|invalid_frame|invalid_agent_frame|backpressure|start_timeout|revoked|admission_expired|shutdown|lease_error) (inbound|outbound|unknown) (gateway|openai|codex|classic) (\S{1,100})$/;
/** A stream line names its speech model; any model of a known family, or "classic none". */
function phoneStreamRule(rule: string): boolean {
  const m = STREAM_RULE.exec(rule);
  if (!m) return false;
  return m[4] === "classic" ? m[5] === "none" : speechFamily(m[4], m[5]) !== null;
}

/** Call content, signatures and provider credentials never belong in Activity. */
export function sanitizePhoneActivity<T>(raw: T): T {
  if (!raw || typeof raw !== "object") return raw;
  const r = raw as Record<string, unknown>;
  if (
    r.host !== "api.twilio.com" &&
    r.rule !== "phone" &&
    !String(r.hook_name ?? "").startsWith("Phone (Twilio)")
  )
    return raw;
  if (r.source === "webhook")
    return {
      ...Object.fromEntries(
        [
          "source",
          "delivery_id",
          "ts",
          "hook_id",
          "verdict",
          "target_vm_id",
          "forward_status",
          "bytes",
          "duration_ms",
          "arrived",
        ].flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]])),
      ),
      hook_name: /^Phone \(Twilio\) \*{4}\d{4}$/.test(String(r.hook_name))
        ? r.hook_name
        : "Phone (Twilio)",
      ...(r.reason ? { reason: "Phone delivery refused" } : {}),
    } as T;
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
    ].flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]])),
  );
  const resources = new Set([
    "",
    "2010-04-01",
    "Accounts",
    "Calls",
    "Calls.json",
  ]);
  return {
    ...safe,
    rule: phoneStreamRule(String(r.rule))
      ? r.rule
      : /^phone: (outbound|call) \*{4}\d{4}$/.test(String(r.rule))
        ? r.rule
        : "phone",
    method: ["GET", "POST", "WS"].includes(String(r.method)) ? r.method : null,
    path:
      r.method === "WS" && r.path === "/phone-stream/[stream]"
        ? "/phone-stream/[stream]"
        : r.host === "api.twilio.com" && typeof r.path === "string"
          ? r.path
              .split("?")[0]
              .split("/")
              .map((p) => (resources.has(p) ? p : "{id}"))
              .join("/")
          : "/hook/{id}",
    ...(r.error ? { error: "Phone request failed" } : {}),
  } as T;
}
