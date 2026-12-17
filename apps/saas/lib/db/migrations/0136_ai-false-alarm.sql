CREATE TABLE "ai_false_alarm" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"host" text NOT NULL,
	"category" text NOT NULL,
	"vm_id" text,
	"created_by_user_id" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_false_alarm" ADD CONSTRAINT "ai_false_alarm_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_false_alarm" ADD CONSTRAINT "ai_false_alarm_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_false_alarm_org_host_category_vm" ON "ai_false_alarm" USING btree ("organization_id","host","category",coalesce("vm_id", ''));--> statement-breakpoint
CREATE INDEX "ai_false_alarm_org_created_idx" ON "ai_false_alarm" USING btree ("organization_id","created_at");