CREATE TABLE "agent_batch" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"created_by_user_id" text,
	"template" text NOT NULL,
	"template_snapshot" jsonb,
	"size" text,
	"location" text,
	"time_zone" text,
	"grant_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"heartbeat_at" timestamp DEFAULT now() NOT NULL,
	"cancelled_at" timestamp,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_batch_item" (
	"id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"note" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"vm_id" text,
	"error" text,
	"warning" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_batch" ADD CONSTRAINT "agent_batch_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch" ADD CONSTRAINT "agent_batch_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_batch_item" ADD CONSTRAINT "agent_batch_item_batch_id_agent_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."agent_batch"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_batch_org_status_idx" ON "agent_batch" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_batch_one_running_uq" ON "agent_batch" USING btree ("organization_id") WHERE "agent_batch"."status" = 'running';--> statement-breakpoint
CREATE INDEX "agent_batch_item_batch_idx" ON "agent_batch_item" USING btree ("batch_id","position");--> statement-breakpoint
CREATE INDEX "event_vm_create_name_idx" ON "event" USING btree (("payload"->>'name'),"created_at") WHERE "event"."type" = 'vm.create';