import crypto from "node:crypto";
import { SignJWT, importPKCS8, importSPKI, jwtVerify } from "jose";

export function generateEd25519Keypair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey, privateKey };
}

export async function signJwt(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  expiresInSeconds = 30,
): Promise<string> {
  const key = await importPKCS8(privateKeyPem, "EdDSA");
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "EdDSA" })
    .setExpirationTime(`${expiresInSeconds}s`)
    .setIssuedAt()
    .sign(key);
}

export async function verifyJwt<T extends Record<string, unknown>>(
  token: string,
  publicKeyPem: string,
): Promise<T> {
  const key = await importSPKI(publicKeyPem, "EdDSA");
  const { payload } = await jwtVerify(token, key, { algorithms: ["EdDSA"] });
  return payload as T;
}

/**
 * Lifetime of a bootstrap token. The clock should start ~when the box is created (mint the token
 * right before `createServer`, not at row-insert), so this only needs to cover Hetzner boot +
 * cloud-init + `ansible-pull` + first `/register` — but we keep generous headroom for slow first
 * boxes / retries. Single-use + consumed on first register, so a longer window is low-risk.
 */
export const BOOTSTRAP_TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // 6h

/**
 * Mint a one-time bootstrap token for a SECURED box to register its self-generated public key.
 * Only the sha256 hash + expiry are persisted on the `vm` row; the plaintext token is shipped to
 * the box via cloud-init and never stored. A control-plane/DB compromise after provisioning
 * therefore yields nothing usable (the hash can't sign, and the token is single-use + expires).
 */
export function generateBootstrapToken(ttlMs = BOOTSTRAP_TOKEN_TTL_MS): {
  token: string;
  hash: string;
  expiresAt: Date;
} {
  const token = crypto.randomBytes(32).toString("hex");
  return { token, hash: hashBootstrapToken(token), expiresAt: new Date(Date.now() + ttlMs) };
}

export function hashBootstrapToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time compare of two hex hashes of equal length. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}
