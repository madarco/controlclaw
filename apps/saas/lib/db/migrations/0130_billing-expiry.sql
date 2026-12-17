CREATE TABLE "org_billing" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"complimentary_until" timestamp,
	"complimentary_plan" text,
	"complimentary_granted_at" timestamp,
	"trial_used_at" timestamp,
	"warned_for_end" timestamp,
	"warned7_at" timestamp,
	"warned3_at" timestamp,
	"warned1_at" timestamp,
	"stopped_at" timestamp,
	"stopped_ended_at" timestamp,
	"stopped_vm_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"restarted_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "livemode" boolean;--> statement-breakpoint
ALTER TABLE "org_billing" ADD CONSTRAINT "org_billing_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;