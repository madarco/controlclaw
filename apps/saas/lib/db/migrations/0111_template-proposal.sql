CREATE TABLE "template_proposal" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"template" text NOT NULL,
	"template_name" text NOT NULL,
	"base_hash" text NOT NULL,
	"vm_id" text NOT NULL,
	"agent_name" text NOT NULL,
	"session_id" text NOT NULL,
	"step" text NOT NULL,
	"files" jsonb NOT NULL,
	"before" jsonb NOT NULL,
	"file_steps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sent_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "template_proposal" ADD CONSTRAINT "template_proposal_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_proposal" ADD CONSTRAINT "template_proposal_sent_by_user_id_user_id_fk" FOREIGN KEY ("sent_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "template_proposal_org_idx" ON "template_proposal" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "template_proposal_session_idx" ON "template_proposal" USING btree ("session_id");