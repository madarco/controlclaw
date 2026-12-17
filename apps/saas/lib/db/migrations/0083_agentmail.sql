CREATE TABLE "agentmail_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"action" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error_code" text,
	"command_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agentmail_inbox" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"address" text NOT NULL,
	"vm_id" text,
	"status" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agentmail_org" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"agentmail_org_id" text,
	"human_email" text,
	"auth_type" text,
	"status" text NOT NULL,
	"limits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "agentmail_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "agentmail_change" ADD CONSTRAINT "agentmail_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agentmail_inbox" ADD CONSTRAINT "agentmail_inbox_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agentmail_inbox" ADD CONSTRAINT "agentmail_inbox_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agentmail_org" ADD CONSTRAINT "agentmail_org_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agentmail_change_one_open" ON "agentmail_change" USING btree ("organization_id") WHERE "agentmail_change"."status" = 'queued';--> statement-breakpoint
CREATE UNIQUE INDEX "agentmail_inbox_org_address" ON "agentmail_inbox" USING btree ("organization_id","address");--> statement-breakpoint
CREATE UNIQUE INDEX "agentmail_inbox_vm" ON "agentmail_inbox" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX "agentmail_inbox_org" ON "agentmail_inbox" USING btree ("organization_id");