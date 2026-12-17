CREATE TYPE "public"."vm_role" AS ENUM('openclaw', 'mitm');--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "role" "vm_role" DEFAULT 'openclaw' NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "secured" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "hetzner_network_id" integer;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "private_ip" text;