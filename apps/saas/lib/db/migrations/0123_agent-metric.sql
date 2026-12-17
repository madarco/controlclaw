CREATE TABLE "agent_metric" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"bucket" timestamp NOT NULL,
	"resolution" text NOT NULL,
	"cpu_pct" real,
	"mem_pct" real,
	"disk_pct" real,
	"disk_volume" text,
	"load1" real
);
--> statement-breakpoint
ALTER TABLE "agent_metric" ADD CONSTRAINT "agent_metric_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_metric_vm_resolution_bucket" ON "agent_metric" USING btree ("vm_id","resolution","bucket");--> statement-breakpoint
CREATE INDEX "agent_metric_org_vm_bucket_idx" ON "agent_metric" USING btree ("organization_id","vm_id","bucket");--> statement-breakpoint
CREATE INDEX "agent_metric_resolution_bucket_idx" ON "agent_metric" USING btree ("resolution","bucket");