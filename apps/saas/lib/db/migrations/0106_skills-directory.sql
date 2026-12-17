CREATE TABLE "agent_skill" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"skill_id" text,
	"version_id" text,
	"hash" text NOT NULL,
	"state" text NOT NULL,
	"apply_id" text,
	"todo_done" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_skill" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"category" text,
	"file_count" integer DEFAULT 0 NOT NULL,
	"runnable_count" integer DEFAULT 0 NOT NULL,
	"todo_count" integer DEFAULT 0 NOT NULL,
	"current_version_id" text NOT NULL,
	"origin" text NOT NULL,
	"origin_detail" jsonb,
	"created_by_user_id" text,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_skill_default" (
	"organization_id" text NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"added_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "org_skill_default_organization_id_source_name_pk" PRIMARY KEY("organization_id","source","name")
);
--> statement-breakpoint
CREATE TABLE "org_skill_rate" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"since" timestamp NOT NULL,
	"count" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_skill_version" (
	"id" text PRIMARY KEY NOT NULL,
	"skill_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"version" integer NOT NULL,
	"hash" text NOT NULL,
	"files" jsonb NOT NULL,
	"setup" jsonb,
	"summary" jsonb NOT NULL,
	"bytes" integer NOT NULL,
	"note" text,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "skill_apply" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"payload_hash" text NOT NULL,
	"skills" jsonb NOT NULL,
	"vm_ids" jsonb NOT NULL,
	"grant_id" text,
	"created_by_user_id" text,
	"status" text DEFAULT 'live' NOT NULL,
	"cancelled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_batch" ADD COLUMN "skills" jsonb;--> statement-breakpoint
ALTER TABLE "agent_skill" ADD CONSTRAINT "agent_skill_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_skill" ADD CONSTRAINT "agent_skill_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_skill" ADD CONSTRAINT "agent_skill_by_user_id_user_id_fk" FOREIGN KEY ("by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill" ADD CONSTRAINT "org_skill_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill" ADD CONSTRAINT "org_skill_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_default" ADD CONSTRAINT "org_skill_default_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_default" ADD CONSTRAINT "org_skill_default_added_by_user_id_user_id_fk" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_rate" ADD CONSTRAINT "org_skill_rate_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_version" ADD CONSTRAINT "org_skill_version_skill_id_org_skill_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."org_skill"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_version" ADD CONSTRAINT "org_skill_version_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_skill_version" ADD CONSTRAINT "org_skill_version_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_apply" ADD CONSTRAINT "skill_apply_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_apply" ADD CONSTRAINT "skill_apply_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_skill_vm_name_idx" ON "agent_skill" USING btree ("vm_id","name");--> statement-breakpoint
CREATE INDEX "agent_skill_org_skill_idx" ON "agent_skill" USING btree ("organization_id","skill_id");--> statement-breakpoint
CREATE INDEX "org_skill_org_idx" ON "org_skill" USING btree ("organization_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "org_skill_org_name_idx" ON "org_skill" USING btree ("organization_id","name") WHERE "org_skill"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "org_skill_version_skill_version_idx" ON "org_skill_version" USING btree ("skill_id","version");--> statement-breakpoint
CREATE INDEX "org_skill_version_org_hash_idx" ON "org_skill_version" USING btree ("organization_id","hash");--> statement-breakpoint
CREATE INDEX "skill_apply_org_status_idx" ON "skill_apply" USING btree ("organization_id","status");