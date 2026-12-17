CREATE TABLE "support_report" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"agent_name" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"steps" text,
	"expected" text,
	"actual" text,
	"severity" text NOT NULL,
	"diagnostics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"box_software" jsonb,
	"status" text DEFAULT 'open' NOT NULL,
	"last_activity_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_report_message" (
	"id" text PRIMARY KEY NOT NULL,
	"report_id" text NOT NULL,
	"author" text NOT NULL,
	"kind" text DEFAULT 'message' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"status" text,
	"vm_id" text,
	"staff_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "support_report" ADD CONSTRAINT "support_report_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_report" ADD CONSTRAINT "support_report_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_report_message" ADD CONSTRAINT "support_report_message_report_id_support_report_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."support_report"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_report_message" ADD CONSTRAINT "support_report_message_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_report_message" ADD CONSTRAINT "support_report_message_staff_user_id_user_id_fk" FOREIGN KEY ("staff_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_report_org_idx" ON "support_report" USING btree ("organization_id","last_activity_at");--> statement-breakpoint
CREATE INDEX "support_report_vm_idx" ON "support_report" USING btree ("vm_id","created_at");--> statement-breakpoint
CREATE INDEX "support_report_status_idx" ON "support_report" USING btree ("status","last_activity_at");--> statement-breakpoint
CREATE INDEX "support_report_message_report_idx" ON "support_report_message" USING btree ("report_id","created_at");