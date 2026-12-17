ALTER TABLE "agent_skill" ADD COLUMN "kind" text DEFAULT 'skill' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_skill" ADD COLUMN "kind" text DEFAULT 'skill' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_skill_default" ADD COLUMN "kind" text DEFAULT 'skill' NOT NULL;--> statement-breakpoint
ALTER TABLE "org_skill_version" ADD COLUMN "always_path" text;--> statement-breakpoint
DROP INDEX "agent_skill_vm_name_idx";--> statement-breakpoint
DROP INDEX "org_skill_org_name_idx";--> statement-breakpoint
ALTER TABLE "org_skill_default" DROP CONSTRAINT "org_skill_default_organization_id_source_name_pk";--> statement-breakpoint
ALTER TABLE "org_skill_default" ADD CONSTRAINT "org_skill_default_organization_id_source_kind_name_pk" PRIMARY KEY("organization_id","source","kind","name");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_skill_vm_name_idx" ON "agent_skill" USING btree ("vm_id","kind","name");--> statement-breakpoint
CREATE UNIQUE INDEX "org_skill_org_name_idx" ON "org_skill" USING btree ("organization_id","kind","name") WHERE "org_skill"."deleted_at" is null;