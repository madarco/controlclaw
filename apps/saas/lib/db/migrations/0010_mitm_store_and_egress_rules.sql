CREATE TYPE "public"."egress_effect" AS ENUM('allow', 'block', 'require_permission');--> statement-breakpoint
CREATE TABLE "egress_rule" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"name" text NOT NULL,
	"match_domain" text NOT NULL,
	"match_path" text,
	"match_method" text,
	"effect" "egress_effect" DEFAULT 'allow' NOT NULL,
	"priority" integer DEFAULT 1000 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mitm_store" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"record" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "egress_rule" ADD CONSTRAINT "egress_rule_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "egress_rule" ADD CONSTRAINT "egress_rule_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mitm_store" ADD CONSTRAINT "mitm_store_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "egress_rule_org_idx" ON "egress_rule" USING btree ("organization_id","enabled","priority");