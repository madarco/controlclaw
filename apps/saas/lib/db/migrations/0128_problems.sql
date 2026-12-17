CREATE TABLE "org_problem_settings" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"emails" boolean DEFAULT true NOT NULL,
	"last_email_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "problem" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"kind" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"key" text NOT NULL,
	"severity" text NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"count" integer DEFAULT 0 NOT NULL,
	"window_start" timestamp,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"opened_at" timestamp,
	"resolved_at" timestamp,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"emailed_at" timestamp,
	"emailed_severity" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "org_problem_settings" ADD CONSTRAINT "org_problem_settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "problem" ADD CONSTRAINT "problem_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "problem" ADD CONSTRAINT "problem_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "problem_org_key_live" ON "problem" USING btree ("organization_id","key") WHERE "problem"."state" <> 'resolved';--> statement-breakpoint
CREATE INDEX "problem_org_state_idx" ON "problem" USING btree ("organization_id","state");--> statement-breakpoint
CREATE INDEX "problem_resolved_at_idx" ON "problem" USING btree ("resolved_at");