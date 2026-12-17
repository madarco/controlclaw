/**
 * The invitation key in this browser tab (docs/features/organizations.md, "Accepting").
 *
 * The key arrives after `#` in the invitation link, or pasted from the email. It is kept in
 * `sessionStorage`, so it lives in this tab only and goes when the tab closes, while the invitee
 * signs in or signs up, which comes back to `/invite/<id>` without the `#` part. It is dropped on
 * accepting, on signing out and when the invitation is no longer open.
 */

const PREFIX = "cc-invite-key:";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null; // Storage off: the key still works for this page.
  }
}

/** The key from the link's `#key=…` (kept for this tab), else the one kept earlier, else null. */
export function readInviteKey(invitationId: string): string | null {
  const match = /(?:^|[#&])key=([^&]+)/.exec(window.location.hash);
  if (match) {
    const key = decodeURIComponent(match[1]);
    rememberInviteKey(invitationId, key);
    return key;
  }
  return storage()?.getItem(PREFIX + invitationId) ?? null;
}

export function rememberInviteKey(invitationId: string, key: string): void {
  try {
    storage()?.setItem(PREFIX + invitationId, key);
  } catch {
    /* Full or off: the key still works for this page. */
  }
}

export function forgetInviteKey(invitationId: string): void {
  storage()?.removeItem(PREFIX + invitationId);
}

/** Every invitation key this tab holds (signing out). */
export function forgetAllInviteKeys(): void {
  const s = storage();
  if (!s) return;
  for (let i = s.length - 1; i >= 0; i--) {
    const k = s.key(i);
    if (k?.startsWith(PREFIX)) s.removeItem(k);
  }
}
