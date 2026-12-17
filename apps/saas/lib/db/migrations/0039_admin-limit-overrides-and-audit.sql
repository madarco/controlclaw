CREATE TABLE "admin_audit" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_email" text,
	"action" text NOT NULL,
	"organization_id" text,
	"organization_name" text,
	"vm_id" text,
	"vm_name" text,
	"before" jsonb,
	"after" jsonb,
	"result" text DEFAULT 'ok' NOT NULL,
	"detail" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization_limit_override" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"included_agents" integer,
	"seats" integer,
	"included_ai_budget" integer,
	"note" text,
	"updated_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_limit_override" ADD CONSTRAINT "organization_limit_override_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_audit_created_idx" ON "admin_audit" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "admin_audit_org_idx" ON "admin_audit" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "admin_audit_vm_idx" ON "admin_audit" USING btree ("vm_id","created_at");