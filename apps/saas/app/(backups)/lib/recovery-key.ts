import {
  fingerprint,
  formatRecoveryKey,
  generateRecipientKeypair,
  parseRecoveryKey,
  publicKeyOf,
  recoveryPublicKeys,
  rewrapDataKey,
} from "@controlclaw/backup-envelope";

// The text format itself lives in the envelope package: `npx @controlclaw/recover` parses the same
// string, and two parsers for the one string somebody wrote on paper is how a key gets eaten.
export { formatRecoveryKey, parseRecoveryKey };

/**
 * The recovery key, as the browser handles it. **This file runs in the page, on purpose.**
 *
 * The secret half of a recovery key is generated here, shown once, and never sent anywhere. The only
 * thing that leaves the page is the public half — and later, after a firewall rebuild, a data key
 * rewrapped to the firewall's current public key. Nothing here writes to storage: a recovery key that
 * survived in `localStorage` would be a recovery key ControlClaw could be compelled to hand over.
 *
 * The string people copy (`ccrk1 a7Kd 9fQz …`) is read and written by
 * `@controlclaw/backup-envelope`'s `recovery-key-format.ts`, because `npx @controlclaw/recover`
 * parses the same one.
 */

export interface NewRecoveryKey {
  /** What the person copies and saves. Shown once and then gone from memory when the page navigates. */
  display: string;
  /** base64 secret key, for the rewrap they may do later in this same page load. */
  secretKey: string;
  /** The X25519 half data keys are wrapped to. One of the two halves sent to the server. */
  publicKey: string;
  /**
   * The Ed25519 half, derived from the same secret. It is what a firewall checks `npx
   * @controlclaw/recover`'s signatures against, and it is as public as the other one — sending it
   * is what makes the offline path possible at all.
   */
  signingPublicKey: string;
  fingerprint: string;
}

export async function createRecoveryKey(): Promise<NewRecoveryKey> {
  const kp = await generateRecipientKeypair();
  const pub = await recoveryPublicKeys(kp.secretKey);
  return {
    display: formatRecoveryKey(kp.secretKey),
    secretKey: kp.secretKey,
    publicKey: kp.publicKey,
    signingPublicKey: pub.signingPublicKey,
    fingerprint: kp.fingerprint,
  };
}

/** What the person has to type before a new key is used: proof they read "shown once". */
export const SAVED_PHRASE = "I saved it";

export function typedSavedPhrase(typed: string): boolean {
  return typed.trim().toLowerCase() === SAVED_PHRASE.toLowerCase();
}

/**
 * The text of the file the "Download" button saves. `npx @controlclaw/recover` and the console's
 * paste field both read the `ccrk1 …` line out of it, so the rest is for the person.
 */
export function recoveryKeyFileText(key: Pick<NewRecoveryKey, "display" | "fingerprint">, createdAt = new Date()): string {
  return (
    `ControlClaw recovery key\n\nKeep this somewhere safe and private. A password manager is ideal.\n` +
    `It opens your backups, and your agents' encrypted disks if every one of your boxes is ever down at once.\n` +
    `Nobody at ControlClaw has it, and we cannot make you another.\n\n` +
    `Key:         ${key.display}\nFingerprint: ${key.fingerprint}\nCreated:     ${createdAt.toISOString()}\n`
  );
}

/** Save the key as a text file, from the page. Nothing is uploaded. */
export function downloadRecoveryKey(key: Pick<NewRecoveryKey, "display" | "fingerprint">): void {
  const blob = new Blob([recoveryKeyFileText(key)], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `controlclaw-recovery-key-${key.fingerprint.slice(0, 9)}.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/**
 * What a pasted recovery key is, so the console can say "this is not the key this backup needs" —
 * and, since the offline path, so a paste can backfill the signing half of a key made before it
 * existed. Both halves are public; the secret stays in this function's caller and goes nowhere.
 */
export async function inspectRecoveryKey(pasted: string): Promise<{ secretKey: string; publicKey: string; signingPublicKey: string; fingerprint: string }> {
  const secretKey = parseRecoveryKey(pasted);
  const publicKey = await publicKeyOf(secretKey);
  const pub = await recoveryPublicKeys(secretKey);
  return { secretKey, publicKey, signingPublicKey: pub.signingPublicKey, fingerprint: await fingerprint(publicKey) };
}

/**
 * The rewrap: open the data key with the pasted recovery key, seal it to the firewall's current
 * public key, and hand back only that. The recovery key itself never leaves this function.
 *
 * `expectFirewallFingerprint` is the owner's check made mechanical: the caller has shown them a
 * fingerprint, and this refuses to wrap to a key that does not match it. It does not make the
 * control plane trustworthy — it served both the key and the fingerprint — but it means a
 * substituted key has to survive a person reading four groups of hex, and it catches the honest
 * mistake of pasting a key while looking at the wrong organisation.
 */
export async function rewrapForFirewall(input: {
  pastedRecoveryKey: string;
  wrappedForRecovery: string;
  firewallPublicKey: string;
  expectFirewallFingerprint: string;
}): Promise<{ wrapped: string; recoveryFingerprint: string }> {
  const actual = await fingerprint(input.firewallPublicKey);
  if (actual !== input.expectFirewallFingerprint) {
    throw new Error("The firewall key on this page doesn’t match its fingerprint. Stop, and check your Backups settings before trying again.");
  }
  const key = await inspectRecoveryKey(input.pastedRecoveryKey);
  const wrapped = await rewrapDataKey({
    wrapped: input.wrappedForRecovery,
    secretKey: key.secretKey,
    toPublicKey: input.firewallPublicKey,
  });
  return { wrapped, recoveryFingerprint: key.fingerprint };
}
