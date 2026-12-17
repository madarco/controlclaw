ALTER TABLE "vm" ADD COLUMN "idle_since" timestamp;--> statement-breakpoint
ALTER TABLE "backup_change" ADD COLUMN "firewall_fingerprint" text;