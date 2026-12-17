-- Idempotent on purpose: the host dry-runs this against production before the merge, so a re-run
-- has to be a no-op rather than an error. Same shape as 0056-0060.
--
-- `store_health` is not new: 0059 added it, but 0060's snapshot was generated from 0058 and never
-- saw it, so the generator put it here again. `IF NOT EXISTS` makes that line a no-op everywhere
-- 0059 already ran, and the snapshot chain (0059 -> 0060 -> 0061) is straight again.
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "store_health" jsonb;--> statement-breakpoint
ALTER TABLE "org_backup_settings" ADD COLUMN IF NOT EXISTS "recovery_awaiting_firewall" boolean DEFAULT false NOT NULL;
