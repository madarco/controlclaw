ALTER TYPE "public"."vm_provider" ADD VALUE 'adopted';--> statement-breakpoint
CREATE TABLE "adoption_code" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"role" text DEFAULT 'mitm' NOT NULL,
	"code_ciphertext" text NOT NULL,
	"code_iv" text NOT NULL,
	"code_auth_tag" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"used_by_vm_id" text,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ALTER COLUMN "ram_gb" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ALTER COLUMN "zone" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ALTER COLUMN "server_type" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "agent_addr" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "pages_address" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "adoption" jsonb;--> statement-breakpoint
ALTER TABLE "adoption_code" ADD CONSTRAINT "adoption_code_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "adoption_code" ADD CONSTRAINT "adoption_code_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "adoption_code_org_idx" ON "adoption_code" USING btree ("organization_id","expires_at");