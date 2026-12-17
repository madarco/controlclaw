-- T-92, the kill switch (apps/saas/docs/features/kill-switch.md).
--
-- Additive: three new tables, nothing existing is touched, so this is safe to run against a
-- database serving the previous release.
--
-- `IF NOT EXISTS` everywhere, and each foreign key guarded by name, is deliberate rather than
-- decorative: previews can share one database and every preview build runs
-- `db:migrate`, so a branch that is renumbered comes back with a new file hash and is applied a
-- second time. Without the guards that is a failed deploy; with them, a no-op.
--
-- 0069 and not the 0067 this task was assigned: T-90 and T-93 merged as 0065 and 0068 while this
-- was in review, and drizzle applies a journal entry only when its `when` is newer than the newest
-- one already applied. A 0067 stamped before 0068 would be skipped in silence on any database that
-- already had 0068 — see `migrations.test.ts`, which is what keeps this honest.
CREATE TABLE IF NOT EXISTS "agent_kill_switch" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"state" text DEFAULT 'off' NOT NULL,
	"source" text DEFAULT 'agent' NOT NULL,
	"enforcement" text,
	"openclaw_stopped" boolean DEFAULT false NOT NULL,
	"engaged_at" timestamp,
	"engaged_by_user_id" text,
	"released_at" timestamp,
	"released_by_user_id" text,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kill_switch" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"engaged" boolean DEFAULT false NOT NULL,
	"engaged_at" timestamp,
	"engaged_by_user_id" text,
	"released_at" timestamp,
	"released_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kill_switch_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"scope" text NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_kill_switch_organization_id_organization_id_fk') THEN
    ALTER TABLE "agent_kill_switch" ADD CONSTRAINT "agent_kill_switch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agent_kill_switch_vm_id_vm_id_fk') THEN
    ALTER TABLE "agent_kill_switch" ADD CONSTRAINT "agent_kill_switch_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kill_switch_organization_id_organization_id_fk') THEN
    ALTER TABLE "kill_switch" ADD CONSTRAINT "kill_switch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kill_switch_change_organization_id_organization_id_fk') THEN
    ALTER TABLE "kill_switch_change" ADD CONSTRAINT "kill_switch_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kill_switch_change_vm_id_vm_id_fk') THEN
    ALTER TABLE "kill_switch_change" ADD CONSTRAINT "kill_switch_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_kill_switch_vm" ON "agent_kill_switch" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_kill_switch_org_idx" ON "agent_kill_switch" USING btree ("organization_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kill_switch_change_org_status_idx" ON "kill_switch_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kill_switch_change_vm_idx" ON "kill_switch_change" USING btree ("vm_id","status");