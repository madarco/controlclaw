-- Idempotent on purpose: the host dry-runs this against production before the merge, so a re-run
-- has to be a no-op rather than an error. Same shape as 0056, 0057 and 0058.
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "store_health" jsonb;
