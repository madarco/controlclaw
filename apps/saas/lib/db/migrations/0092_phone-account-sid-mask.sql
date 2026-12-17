DROP INDEX "phone_account_sid_unique";--> statement-breakpoint
-- Retain the reservation even for a legacy row without its account hash.
UPDATE "phone_account"
SET "account_key" = encode(sha256(convert_to(lower("account_sid"), 'UTF8')), 'hex')
WHERE "account_key" IS NULL AND "account_sid" ~* '^AC[0-9a-f]{32}$';
--> statement-breakpoint
UPDATE "phone_account"
SET "account_sid" = regexp_replace("account_sid", 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi'),
    "snapshot" = regexp_replace("snapshot"::text, 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi')::jsonb;
--> statement-breakpoint
UPDATE "phone_change"
SET "summary" = regexp_replace("summary", 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi'),
    "error" = regexp_replace("error", 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi'),
    "sent_via" = regexp_replace("sent_via", 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi');
--> statement-breakpoint
UPDATE "firewall_command"
SET "result" = regexp_replace("result"::text, 'AC[0-9a-f]{28}([0-9a-f]{4})', 'AC…\1', 'gi')::jsonb
WHERE "action" LIKE 'phone.%' AND "result" IS NOT NULL;
