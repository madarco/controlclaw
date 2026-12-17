/** Shared recipients for infrastructure alerts. The sender is lib/email's default. */
export function opsRecipients(): string[] {
  return parseList(process.env.OPS_ALERT_EMAILS);
}

/**
 * Who gets the new sign-up and new agent emails (docs/email.md). `OPS_NOTIFY_EMAILS` when it is set,
 * otherwise the same list as the alerts. `off` (or `none`) turns these two emails off without
 * touching the alerts.
 */
export function opsNotifyRecipients(): string[] {
  const own = process.env.OPS_NOTIFY_EMAILS;
  if (own === undefined || own.trim() === "") return opsRecipients();
  if (["off", "none"].includes(own.trim().toLowerCase())) return [];
  return parseList(own);
}

function parseList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
