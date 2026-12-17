import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { poolPublicFactsSchema } from "./ready-pool-public";
const key = generateKeyPairSync("ed25519");
const pub = key.publicKey.export({ format: "pem", type: "spki" }).toString();
const priv = key.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
assert.ok(poolPublicFactsSchema.safeParse({ vmPublicKey: pub }).success);
assert.ok(poolPublicFactsSchema.safeParse({ vmPublicKey: pub, tangThumbprint: "a".repeat(43) }).success);
for (const bad of [
  { vmPublicKey: priv }, { vmPublicKey: pub + priv }, { vmPublicKey: pub, privateKey: priv },
  { vmPublicKey: pub, tangThumbprint: "not a Tang pin" },
  { vmPublicKey: pub, ca: { cert: pub, signature: "a".repeat(86) + "==" } },
]) assert.equal(poolPublicFactsSchema.safeParse(bad).success, false);
console.log("Pool public facts reject private material, unknown fields and invalid CA proofs");
