CREATE TABLE "ai_finding_turn" (
	"id" text PRIMARY KEY NOT NULL,
	"activity_id" text NOT NULL,
	"organization_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"question" text,
	"asked_by" text,
	"status" text NOT NULL,
	"error" text,
	"messages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text,
	"steps" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "ai_finding_review" ADD COLUMN "reused_from" text;--> statement-breakpoint
ALTER TABLE "ai_finding_review" ADD COLUMN "doctor_session_id" text;--> statement-breakpoint
ALTER TABLE "ai_finding_turn" ADD CONSTRAINT "ai_finding_turn_activity_id_agent_activity_id_fk" FOREIGN KEY ("activity_id") REFERENCES "public"."agent_activity"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_finding_turn" ADD CONSTRAINT "ai_finding_turn_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_finding_turn" ADD CONSTRAINT "ai_finding_turn_asked_by_user_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_finding_turn_seq" ON "ai_finding_turn" USING btree ("activity_id","seq");--> statement-breakpoint
CREATE INDEX "ai_finding_turn_org_created_idx" ON "ai_finding_turn" USING btree ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "ai_finding_review" ADD CONSTRAINT "ai_finding_review_reused_from_agent_activity_id_fk" FOREIGN KEY ("reused_from") REFERENCES "public"."agent_activity"("id") ON DELETE set null ON UPDATE no action;