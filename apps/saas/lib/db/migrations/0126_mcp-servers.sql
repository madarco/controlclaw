CREATE TABLE "mcp_server" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"auth" text NOT NULL,
	"header_name" text,
	"oauth_issuer" text,
	"oauth_account" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"server_name" text,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tools_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_server_assignment" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"server_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_server_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"server_id" text,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"oauth_state" text,
	"oauth_url" text,
	"oauth_started_at" timestamp,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_server" ADD CONSTRAINT "mcp_server_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_assignment" ADD CONSTRAINT "mcp_server_assignment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_assignment" ADD CONSTRAINT "mcp_server_assignment_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_assignment" ADD CONSTRAINT "mcp_server_assignment_server_id_mcp_server_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."mcp_server"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_change" ADD CONSTRAINT "mcp_server_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_change" ADD CONSTRAINT "mcp_server_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_change" ADD CONSTRAINT "mcp_server_change_server_id_mcp_server_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."mcp_server"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_server_org_idx" ON "mcp_server" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_server_org_name_live" ON "mcp_server" USING btree ("organization_id","name") WHERE "mcp_server"."state" <> 'removed';--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_server_assignment_vm_server" ON "mcp_server_assignment" USING btree ("vm_id","server_id");--> statement-breakpoint
CREATE INDEX "mcp_server_assignment_org_idx" ON "mcp_server_assignment" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "mcp_server_change_org_status_idx" ON "mcp_server_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_server_change_oauth_state" ON "mcp_server_change" USING btree ("oauth_state");