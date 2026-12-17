-- T-100, updating a whole organization in one go (apps/saas/docs/features/agent-updates.md).
--
-- Additive: two new tables and one new nullable column, so this is safe to run against a database
-- serving the previous release. Nothing existing is rewritten and no default is backfilled.
--
-- `IF NOT EXISTS` everywhere, and each foreign key guarded by name, is deliberate rather than
-- decorative: previews can share one database and every preview build runs
-- `db:migrate`, so a branch that is renumbered comes back with a new file hash and is applied a
-- second time. Without the guards that is a failed deploy; with them, a no-op.
--
-- `vm.disk_tang_at` is the one addition that is not about batches. `disk_tang_thumbprint` is only
-- ever written when a box actually named one, so a box whose tangd has died keeps yesterday's
-- value — which is how T-97 stayed invisible. This timestamp moves only when a thumbprint arrived,
-- which is what lets the batch prove the firewall's tang answers before it starts the agents.
CREATE TABLE IF NOT EXISTS "org_update_batch" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"error" text,
	"requested_by_user_id" text,
	"started_at" timestamp,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "org_update_batch_item" (
	"id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"role" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"skip_reason" text,
	"error" text,
	"from_commit" text,
	"to_commit" text,
	"change_id" text,
	"started_at" timestamp,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN IF NOT EXISTS "disk_tang_at" timestamp;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_update_batch_organization_id_organization_id_fk') THEN
    ALTER TABLE "org_update_batch" ADD CONSTRAINT "org_update_batch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_update_batch_item_batch_id_org_update_batch_id_fk') THEN
    ALTER TABLE "org_update_batch_item" ADD CONSTRAINT "org_update_batch_item_batch_id_org_update_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."org_update_batch"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_update_batch_item_vm_id_vm_id_fk') THEN
    ALTER TABLE "org_update_batch_item" ADD CONSTRAINT "org_update_batch_item_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "org_update_batch_org_status_idx" ON "org_update_batch" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "org_update_batch_item_batch_idx" ON "org_update_batch_item" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "org_update_batch_item_batch_vm_uq" ON "org_update_batch_item" USING btree ("batch_id","vm_id");
