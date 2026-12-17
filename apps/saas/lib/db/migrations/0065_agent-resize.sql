-- T-90, resizing an agent. Purely additive: one enum label, one nullable column, one new table.
-- Nothing is dropped, nothing is rewritten, and no existing row changes.
--
-- Every statement carries `IF NOT EXISTS` (and the foreign keys are inlined into the CREATE, since
-- Postgres has no `ADD CONSTRAINT IF NOT EXISTS`) for the reason 0064 gives: previews can share
-- one database and every preview build runs `db:migrate`, so a branch that
-- gets renumbered comes back with a new file hash and is applied a second time. Without the guards
-- that is a failed deploy; with them, a no-op.
ALTER TYPE "public"."vm_status" ADD VALUE IF NOT EXISTS 'resizing';--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_gb" integer;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "vm_resize" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	"vm_id" text NOT NULL REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action,
	"status" text DEFAULT 'running' NOT NULL,
	"from_size" text NOT NULL,
	"to_size" text NOT NULL,
	"from_server_type" text NOT NULL,
	"from_ram_gb" integer NOT NULL,
	"from_disk_gb" integer,
	"to_server_type" text,
	"downtime_seconds" integer,
	"error" text,
	"rolled_back" boolean DEFAULT false NOT NULL,
	"requested_by_user_id" text,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "vm_resize_one_running_per_vm" ON "vm_resize" USING btree ("vm_id") WHERE "vm_resize"."status" = 'running';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vm_resize_vm_idx" ON "vm_resize" USING btree ("vm_id","created_at");
