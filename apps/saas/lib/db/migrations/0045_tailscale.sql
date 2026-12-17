CREATE TABLE "agent_tailscale" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"state" text DEFAULT 'off' NOT NULL,
	"ssh" boolean DEFAULT false NOT NULL,
	"tailnet_name" text,
	"tailnet_ip" text,
	"reported_at" timestamp,
	"joined_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tailscale_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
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
ALTER TABLE "agent_tailscale" ADD CONSTRAINT "agent_tailscale_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tailscale" ADD CONSTRAINT "agent_tailscale_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tailscale_change" ADD CONSTRAINT "tailscale_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tailscale_change" ADD CONSTRAINT "tailscale_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_tailscale_vm" ON "agent_tailscale" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX "agent_tailscale_org_idx" ON "agent_tailscale" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "tailscale_change_vm_status_idx" ON "tailscale_change" USING btree ("vm_id","status");--> statement-breakpoint
CREATE INDEX "tailscale_change_org_status_idx" ON "tailscale_change" USING btree ("organization_id","status");