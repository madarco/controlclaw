/**
 * Masks secrets in log lines before they leave a box. Shared by the agent's Logs page
 * (rust/bins/vm-agent/src/boxside/logs.rs) and the firewall's (rust/bins/mitm-agent/src/core/fw_logs.rs), so
 * the two mask the same shapes.
 *
 * Two nets: the exact values the box knows are secret (a gateway token, a channel token, a key
 * file), and anything that looks like a credential in a URL or header. Phone numbers keep only
 * their last four digits, the way the console shows a number.
 */

/** Values shorter than this are skipped: masking a short word would mask ordinary text too. */
export const MIN_SECRET_LENGTH = 8;

// key=value pairs in URLs / query strings / log text whose key names a credential.
const PARAM_RE =
  /\b(token|api[_-]?key|key|secret|password|passwd|code_challenge|code_verifier|access_token|refresh_token|client_secret|authorization)=([^&\s"'`,;]+)/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g;
// Phone numbers in international format, as Twilio and the voice-call plugin write them.
const PHONE_RE = /\+\d{7,15}\b/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A redactor for these exact values plus the patterns. Multi-line values (a PEM key) are also
 * masked line by line, since a log carries them one line at a time. Longest first, so a value
 * that contains another is masked whole.
 */
export function makeRedactor(values: Iterable<string>): (text: string) => string {
  const exact = new Set<string>();
  for (const value of values) {
    for (const part of [value, ...value.split("\n")]) {
      const v = part.trim();
      if (v.length >= MIN_SECRET_LENGTH) exact.add(v);
    }
  }
  const sorted = [...exact].sort((a, b) => b.length - a.length);
  const secretRe = sorted.length ? new RegExp(sorted.map(escapeRegExp).join("|"), "g") : null;
  return (text: string) => {
    let out = text;
    if (secretRe) out = out.replace(secretRe, "[redacted]");
    out = out.replace(PARAM_RE, (_m, k: string) => `${k}=[redacted]`);
    out = out.replace(BEARER_RE, "Bearer [redacted]");
    out = out.replace(PHONE_RE, (m) => `+…${m.slice(-4)}`);
    return out;
  };
}
