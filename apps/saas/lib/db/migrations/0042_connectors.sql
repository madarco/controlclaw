CREATE TABLE "connector_assignment" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connector_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"connection_id" text,
	"service" text NOT NULL,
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
	"oauth_request_id" text,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connector_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"runtime_id" text,
	"runtime_alias" text,
	"service" text NOT NULL,
	"auth_type" text NOT NULL,
	"label" text,
	"account_label" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"runtime_state" text,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "connectors_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "connector_assignment" ADD CONSTRAINT "connector_assignment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_assignment" ADD CONSTRAINT "connector_assignment_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_assignment" ADD CONSTRAINT "connector_assignment_connection_id_connector_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connector_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_change" ADD CONSTRAINT "connector_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_change" ADD CONSTRAINT "connector_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_change" ADD CONSTRAINT "connector_change_connection_id_connector_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connector_connection"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_connection" ADD CONSTRAINT "connector_connection_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connector_assignment_vm_connection" ON "connector_assignment" USING btree ("vm_id","connection_id");--> statement-breakpoint
CREATE INDEX "connector_assignment_org_idx" ON "connector_assignment" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "connector_change_org_status_idx" ON "connector_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "connector_change_vm_idx" ON "connector_change" USING btree ("vm_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_change_oauth_state" ON "connector_change" USING btree ("oauth_state");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_connection_org_runtime" ON "connector_connection" USING btree ("organization_id","runtime_id");--> statement-breakpoint
CREATE INDEX "connector_connection_org_idx" ON "connector_connection" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "connector_connection_org_service_idx" ON "connector_connection" USING btree ("organization_id","service");