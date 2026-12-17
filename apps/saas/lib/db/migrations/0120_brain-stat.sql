CREATE TABLE "brain_stat" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"box_id" text NOT NULL,
	"ts" timestamp NOT NULL,
	"page_count" integer NOT NULL,
	"chunk_count" integer NOT NULL,
	"by_type" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"disk_used_bytes" bigint,
	"disk_free_bytes" bigint
);
--> statement-breakpoint
ALTER TABLE "brain_stat" ADD CONSTRAINT "brain_stat_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_stat" ADD CONSTRAINT "brain_stat_box_id_vm_id_fk" FOREIGN KEY ("box_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "brain_stat_box_ts" ON "brain_stat" USING btree ("box_id","ts");--> statement-breakpoint
CREATE INDEX "brain_stat_org_ts_idx" ON "brain_stat" USING btree ("organization_id","ts");