import test from "node:test";
import assert from "node:assert/strict";
import { ingestActivityInputSchema } from "./activity-ingest.schema";

test("an oversized optional path does not discard adjacent voice activity", () => {
  const base = { ts: 1_700_000_000, effect: "allow", method: "GET" };
  const parsed = ingestActivityInputSchema.parse({ records: [
    { ...base, flow_id: "large-google-path", host: "www.gstatic.com", path: "/assets/" + "x".repeat(7200), request_body: "must not be stored" },
    { ...base, flow_id: "voice-upgrade", host: "ai-gateway.vercel.sh", path: "/v4/ai/realtime-model" },
  ] });
  assert.equal(parsed.records.length, 2);
  assert.equal((parsed.records[0] as { path: unknown }).path, null);
  assert.equal((parsed.records[1] as { path: unknown }).path, "/v4/ai/realtime-model");
  assert.ok(!JSON.stringify(parsed).includes("must not be stored"));
});

test("normal bounded paths survive and required invalid fields still reject the batch", () => {
  const record = { flow_id: "f", ts: 1_700_000_000, effect: "allow", path: "/" + "x".repeat(2047) };
  assert.equal((ingestActivityInputSchema.parse({ records: [record] }).records[0] as { path: string }).path.length, 2048);
  assert.equal(ingestActivityInputSchema.safeParse({ records: [{ ...record, flow_id: "" }] }).success, false);
});
