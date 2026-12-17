import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { backupStoreConfig, objectKeyFor, presign } from "./store.server";

/**
 * The firewall only lets a box reach the backup bucket with a URL shaped exactly like the ones
 * `presign` makes (`backup_refusal` in rust/bins/cc-proxy/src/http/backup.rs: these query parameters
 * and no other, SigV4, keys under the organisation's id). This ties the two together, so a change to
 * the presigner fails here and not on every box in production (docs/ops/t-sni-passthrough.md).
 */
const proxy = readFileSync(join(__dirname, "../../../../../rust/bins/cc-proxy/src/http/backup.rs"), "utf8");

function firewallParams(): Set<string> {
  const m = /^const PRESIGNED: \[&str; \d+\] = \[([^\]]*)\]/m.exec(proxy);
  assert.ok(m, "backup.rs no longer has PRESIGNED; update this test with the firewall's check");
  return new Set([...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
}

const aws = backupStoreConfig({ BACKUP_S3_BUCKET: "controlclaw-backups", BACKUP_S3_REGION: "eu-west-1", BACKUP_S3_ACCESS_KEY: "AKIA", BACKUP_S3_SECRET_KEY: "s" } as unknown as NodeJS.ProcessEnv)!;
// The key the control plane really presigns, not a copy of its shape.
const key = objectKeyFor({ organizationId: "org1", backupId: "b1", archiveKind: "workspace" });
const minio = backupStoreConfig({ BACKUP_S3_BUCKET: "controlclaw-backups-dev", BACKUP_S3_REGION: "us-east-1", BACKUP_S3_ACCESS_KEY: "k", BACKUP_S3_SECRET_KEY: "s", BACKUP_S3_ENDPOINT: "https://store.example" } as unknown as NodeJS.ProcessEnv)!;

describe("presigned backup URLs are what the firewall lets through", () => {
  for (const method of ["GET", "PUT", "HEAD"] as const) {
    it(`${method}: exactly the firewall's query parameters, SigV4`, () => {
      const url = new URL(presign(aws, method, key, 300));
      const keys = [...url.searchParams.keys()];
      assert.deepEqual(new Set(keys), firewallParams());
      assert.equal(keys.length, firewallParams().size, "no parameter twice");
      assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    });
  }

  it("AWS is the virtual-hosted name the firewall reads the bucket from, on https:443", () => {
    const url = new URL(presign(aws, "PUT", key, 300));
    assert.equal(url.protocol, "https:");
    assert.equal(url.port, "");
    assert.equal(url.host, "controlclaw-backups.s3.eu-west-1.amazonaws.com", `${url.host} is not <bucket>.s3.<region>.amazonaws.com`);
    // The firewall's own test reads the bucket off that very name.
    assert.ok(proxy.includes(`Some("${url.host}")`), "backup.rs no longer tests this host; update this test with the firewall's");
  });

  it("the key starts with the organisation's id, as the firewall checks", () => {
    const url = new URL(presign(aws, "GET", key, 300));
    assert.equal(url.pathname.split("/")[1], "org1");
    const path = new URL(presign(minio, "GET", key, 300)).pathname;
    assert.equal(path, `/controlclaw-backups-dev/${key}`, "path-style: bucket, then the key");
    assert.equal(path.split("/")[2], "org1", "path-style: the org is the first segment after the bucket");
  });
});
