CREATE TABLE "agent_session" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_session" ADD CONSTRAINT "agent_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_session_vm_kind_external_key" ON "agent_session" USING btree ("vm_id","kind","external_id");--> statement-breakpoint
CREATE INDEX "agent_session_org_vm_started_idx" ON "agent_session" USING btree ("organization_id","vm_id","started_at");