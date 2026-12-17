-- Additive: enum values only, no data change.
--
-- `IF NOT EXISTS` is added by hand to what drizzle-kit generated, because this migration can be
-- offered to a database that already has the labels. previews can share one
-- database and every preview build runs `db:migrate`, so a branch that gets renumbered — this one
-- moved off 0063 once T-84 took that number — comes back with a new file hash and is applied again.
-- Without the guard that is a failed deploy; with it, a no-op.
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cx43';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx21';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx22';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx31';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx32';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx41';--> statement-breakpoint
ALTER TYPE "public"."vm_server_type" ADD VALUE IF NOT EXISTS 'cpx42';--> statement-breakpoint
ALTER TYPE "public"."vm_zone" ADD VALUE IF NOT EXISTS 'apac';