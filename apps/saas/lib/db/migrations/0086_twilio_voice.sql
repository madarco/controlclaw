CREATE TABLE "phone_account" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"account_sid" text,
	"assigned_vm_id" text,
	"snapshot" jsonb,
	"needs_token" boolean DEFAULT false NOT NULL,
	"seen_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "phone_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"summary" text NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"error" text,
	"command_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "phone_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "phone_account" ADD CONSTRAINT "phone_account_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_account" ADD CONSTRAINT "phone_account_assigned_vm_id_vm_id_fk" FOREIGN KEY ("assigned_vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_change" ADD CONSTRAINT "phone_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "phone_account_sid_unique" ON "phone_account" USING btree ("account_sid");--> statement-breakpoint
CREATE UNIQUE INDEX "phone_account_agent_unique" ON "phone_account" USING btree ("assigned_vm_id");--> statement-breakpoint
CREATE UNIQUE INDEX "phone_change_one_open" ON "phone_change" USING btree ("organization_id") WHERE "phone_change"."status" in ('queued', 'awaiting_code');