ALTER TABLE "doctor_session" ADD COLUMN "kind" text DEFAULT 'repair-agent' NOT NULL;--> statement-breakpoint
-- Repairs of the firewall itself made before the column: the target is the firewall's own row.
UPDATE "doctor_session" SET "kind" = 'repair-firewall' WHERE "vm_id" = "firewall_vm_id";
