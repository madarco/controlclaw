/**
 * A readable name for a passkey that was never given one.
 *
 * An AAGUID identifies the authenticator *model*, not the device and not the person, and it only
 * exists in the registration response. The list is deliberately short and is a convenience, never
 * something to key on: most platforms zero it under the default `attestation: "none"` flow — Apple
 * devices always do — so "Passkey" is the common answer rather than the fallback nobody hits.
 *
 * The full community-maintained list lives at
 * https://github.com/passkeydeveloper/passkey-authenticator-aaguids; names below mirror it.
 */
const KNOWN_AUTHENTICATORS: Record<string, string> = {
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "Apple Passwords",
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud Keychain",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "b78a0a55-6ef8-d246-a042-ba0f6d55050c": "LastPass",
  "b84e4048-15dc-4dd0-8640-f4f60813c8af": "NordPass",
  "50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
  "0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6": "Keeper",
  "53414d53-554e-4700-0000-000000000000": "Samsung Pass",
};

/** What to call an unnamed passkey. Never empty, so a list row always has something to show. */
export function passkeyLabel(aaguid: string | null | undefined): string {
  if (!aaguid) return "Passkey";
  return KNOWN_AUTHENTICATORS[aaguid.toLowerCase()] ?? "Passkey";
}
