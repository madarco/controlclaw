CREATE TABLE "vm_config" (
	"id" text PRIMARY KEY NOT NULL,
	"vm_id" text NOT NULL,
	"tailscale_enabled" boolean DEFAULT false NOT NULL,
	"tailscale_auth_key" text,
	"browser_stream_enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "vm_config_vm_id_unique" UNIQUE("vm_id")
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "vm_public_key" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "vm_private_key" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "saas_public_key" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "saas_private_key" text;--> statement-breakpoint
ALTER TABLE "vm_config" ADD CONSTRAINT "vm_config_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;