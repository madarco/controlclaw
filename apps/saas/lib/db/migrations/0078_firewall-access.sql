-- T-106 PR 3, browser enrollment (docs/plans/browser-enrollment.md): what the org's firewall last
-- said about Opens — whether it takes them, and the browsers it has enrolled. One nullable jsonb
-- column on `vm`, written from the firewall's heartbeat. Purely additive; nothing is backfilled.
--
-- Numbered 0078, not 0077: 0077 is reserved for GBrain PR 5. `IF NOT EXISTS` for the reason 0064
-- gives (previews can share one database and a renumbered branch is applied twice).
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "access" jsonb;
