CREATE TYPE "public"."vm_snapshot_consistency" AS ENUM('live', 'stopped');--> statement-breakpoint
CREATE TYPE "public"."vm_snapshot_reason" AS ENUM('manual', 'pre_update', 'pre_delete');--> statement-breakpoint
CREATE TYPE "public"."vm_snapshot_status" AS ENUM('creating', 'ready', 'failed', 'deleted', 'expired');--> statement-breakpoint
CREATE TABLE "vm_snapshot" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"vm_name" text NOT NULL,
	"vm_kind" text NOT NULL,
	"provider" "vm_provider" NOT NULL,
	"provider_image_id" text,
	"provider_action_id" text,
	"provider_server_id" integer,
	"environment" text NOT NULL,
	"status" "vm_snapshot_status" DEFAULT 'creating' NOT NULL,
	"reason" "vm_snapshot_reason" DEFAULT 'manual' NOT NULL,
	"consistency" "vm_snapshot_consistency" DEFAULT 'live' NOT NULL,
	"restart_after" boolean DEFAULT false NOT NULL,
	"label" text NOT NULL,
	"size_gb" numeric(12, 3),
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"ready_at" timestamp,
	"expires_at" timestamp,
	"deleted_at" timestamp,
	"error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm_snapshot" ADD CONSTRAINT "vm_snapshot_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vm_snapshot_vm_idx" ON "vm_snapshot" USING btree ("vm_id","status","created_at");--> statement-breakpoint
CREATE INDEX "vm_snapshot_org_idx" ON "vm_snapshot" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "vm_snapshot_expiry_idx" ON "vm_snapshot" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "vm_snapshot_one_creating_per_vm" ON "vm_snapshot" USING btree ("vm_id") WHERE "vm_snapshot"."status" = 'creating';