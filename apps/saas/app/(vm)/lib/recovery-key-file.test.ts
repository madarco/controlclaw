/**
 * Reading the recovery key out of the file the "Download" button saves.
 * Run: npx tsx "app/(vm)/lib/recovery-key-file.test.ts"
 */
import assert from "node:assert/strict";
import { createRecoveryKey, parseRecoveryKey, recoveryKeyFileText } from "@/app/(backups)/lib/recovery-key";
import { recoveryKeyFromFile } from "./recovery-key-file";

async function main() {
  // A real downloaded file, made by the same code as the download.
  const key = await createRecoveryKey();
  const file = recoveryKeyFileText(key, new Date("2026-09-29T10:00:00Z"));
  const found = recoveryKeyFromFile(file);
  assert.equal(found, key.display, "the key line of the downloaded file");
  assert.equal(parseRecoveryKey(found ?? ""), key.secretKey, "and the unlock's own parse reads it back to the same secret");

  // Saved by an editor that rewrote the line endings.
  assert.equal(recoveryKeyFromFile(file.replace(/\n/g, "\r\n")), key.display, "CRLF line endings");

  // Junk: a file that is not a key file, and one that is empty.
  assert.equal(recoveryKeyFromFile("# Shopping list\n\n- milk\n- eggs\n- a very long string of bread\n"), null, "a text file with no key");
  assert.equal(recoveryKeyFromFile('{"type":"service_account","client_email":"x@y.iam.gserviceaccount.com"}'), null, "a JSON credential");
  assert.equal(recoveryKeyFromFile(""), null, "an empty file");

  // A cut-off key is not a key: the parser wants all 43 characters.
  assert.equal(recoveryKeyFromFile(file.replace(key.display, key.display.slice(0, 30))), null, "a truncated key");

  console.log("recovery-key-file: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
