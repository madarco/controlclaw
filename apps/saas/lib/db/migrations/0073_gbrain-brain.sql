-- T-101 PR 2, the brain (docs/plans/gbrain.md §11). Purely additive: one new table. Nothing existing
-- is dropped, rewritten or backfilled, so this is safe against a database serving the previous release.
--
-- `IF NOT EXISTS` on every statement, and the foreign keys inlined into the CREATE (Postgres has no
-- `ADD CONSTRAINT IF NOT EXISTS`), for the reason 0064 gives: Vercel's preview environments share one
-- Neon database and every preview build runs `db:migrate`, so a renumbered branch is applied twice.
CREATE TABLE IF NOT EXISTS "brain" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action,
	"vm_id" text REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action,
	"name" text DEFAULT 'Organization brain' NOT NULL,
	"size" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "brain_one_per_org" ON "brain" USING btree ("organization_id");
