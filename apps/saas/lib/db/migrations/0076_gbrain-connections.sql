-- T-101 PR 4, connecting agents to the brain (docs/plans/gbrain.md §5, §8). Purely additive: two new
-- tables. Nothing existing is dropped, rewritten or backfilled.
--
-- `IF NOT EXISTS` on every statement, and the foreign keys inlined into the CREATE (Postgres has no
-- `ADD CONSTRAINT IF NOT EXISTS`), for the reason 0064 gives: Vercel's preview environments share one
-- Neon database and every preview build runs `db:migrate`, so a renumbered branch is applied twice.
--
-- Generating this also picked up `vm.domain_suffix`, which 0074 added by hand; it is not repeated
-- here, and 0076_snapshot.json now includes it.
CREATE TABLE IF NOT EXISTS "brain_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	"brain_id" text NOT NULL REFERENCES "public"."brain"("id") ON DELETE cascade ON UPDATE no action,
	"agent_vm_id" text NOT NULL REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action,
	"scope" text NOT NULL,
	"agent_private_ip" text,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "brain_connection_brain_agent" ON "brain_connection" USING btree ("brain_id","agent_vm_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "brain_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	"brain_id" text NOT NULL REFERENCES "public"."brain"("id") ON DELETE cascade ON UPDATE no action,
	"agent_vm_id" text NOT NULL REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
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
CREATE INDEX IF NOT EXISTS "brain_change_brain_status_idx" ON "brain_change" USING btree ("brain_id","status");
