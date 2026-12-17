CREATE TYPE "public"."web_search_provider" AS ENUM('tavily', 'brave');--> statement-breakpoint
CREATE TABLE "web_search_agent_state" (
	"vm_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"provider" text,
	"state" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_search_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"credential_id" text,
	"provider" "web_search_provider" NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "web_search_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"provider" "web_search_provider" NOT NULL,
	"hint" text,
	"placeholder" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "web_search_agent_state" ADD CONSTRAINT "web_search_agent_state_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_search_agent_state" ADD CONSTRAINT "web_search_agent_state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_search_change" ADD CONSTRAINT "web_search_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_search_change" ADD CONSTRAINT "web_search_change_credential_id_web_search_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."web_search_credential"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_search_credential" ADD CONSTRAINT "web_search_credential_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "web_search_agent_state_org_idx" ON "web_search_agent_state" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "web_search_change_org_status_idx" ON "web_search_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "web_search_change_org_idx" ON "web_search_change" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "web_search_credential_org" ON "web_search_credential" USING btree ("organization_id");