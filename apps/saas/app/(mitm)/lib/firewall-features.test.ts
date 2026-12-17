import assert from "node:assert/strict";
import { test } from "node:test";
import { firewallHeartbeatSchema } from "./firewall.schema";

test("a fully provisioned firewall can report every feature including Doctor chat", () => {
  const features = ["included_ai", "web_search", "meetings_transcript", "tailscale", "devices", "gbrain", "drive_folders", "google_account", "agentmail", "phone", "secrets", "connectors", "self_update", "update_all", "backups", "residential_exit", "kill_switch", "open_v1", "doctor_v1", "doctor_chat", "doctor_terminal", "open_logs", "open_whatsapp", "open_phone"];
  const beat = firewallHeartbeatSchema.parse({ proxy: "active", features });
  assert.deepEqual(beat.features, features);
  // Never a reason to refuse the beat (firewall.schema.ts): release 1.12.0 sent exactly 64 words and the
  // 65th cost a firewall its control channel when the cap refused it.
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", features: Array(65).fill("feature") }).features?.length, 65);
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", features: Array(300).fill("feature") }).features?.length, 256);
  const odd = firewallHeartbeatSchema.parse({ proxy: "active", features: ["ok", 3, "x".repeat(65), "", "tailnet_serve"] });
  assert.deepEqual(odd.features, ["ok", "tailnet_serve"]);
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", features: "not a list" }).features, undefined);
});
