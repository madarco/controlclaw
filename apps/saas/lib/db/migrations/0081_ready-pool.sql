CREATE TABLE "ready_pool_box" (
	"id" text PRIMARY KEY NOT NULL,
	"pair_id" text NOT NULL,
	"environment" text NOT NULL,
	"role" text NOT NULL,
	"server_id" integer,
	"primary_ip_id" integer,
	"ipv4" text,
	"private_ip" text,
	"server_type" text,
	"disk_gb" integer,
	"token_hash" text,
	"token_expires_at" timestamp NOT NULL,
	"consumed_at" timestamp,
	"last_seen_at" timestamp,
	"ready" boolean DEFAULT false NOT NULL,
	CONSTRAINT "ready_pool_box_serverId_unique" UNIQUE("server_id")
);
--> statement-breakpoint
CREATE TABLE "ready_pool_config" (
	"id" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"size" text NOT NULL,
	"location" text NOT NULL,
	"target_count" integer DEFAULT 0 NOT NULL,
	"max_age_hours" integer DEFAULT 72 NOT NULL,
	"last_top_up_at" timestamp,
	"last_success_at" timestamp,
	"last_error" text,
	"failures" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp,
	CONSTRAINT "ready_pool_target_bounds" CHECK ("ready_pool_config"."target_count" between 0 and 4),
	CONSTRAINT "ready_pool_size" CHECK ("ready_pool_config"."size" in ('small', 'standard')),
	CONSTRAINT "ready_pool_age_bounds" CHECK ("ready_pool_config"."max_age_hours" between 1 and 168)
);
--> statement-breakpoint
CREATE TABLE "ready_pool_event" (
	"id" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"pair_id" text,
	"organization_id" text,
	"size" text,
	"location" text,
	"kind" text NOT NULL,
	"code" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ready_pool_pair" (
	"id" text PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"config_id" text NOT NULL,
	"size" text NOT NULL,
	"location" text NOT NULL,
	"state" text DEFAULT 'creating' NOT NULL,
	"generation" integer NOT NULL,
	"image_id" integer NOT NULL,
	"ansible_commit" text NOT NULL,
	"ansible_repo" text NOT NULL,
	"ansible_branch" text NOT NULL,
	"network_id" integer,
	"quarantine_firewall_id" integer,
	"hourly_cents" integer DEFAULT 0 NOT NULL,
	"organization_id" text,
	"agent_vm_id" text,
	"firewall_vm_id" text,
	"claim_input" jsonb,
	"handoff_enabled" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"ready_at" timestamp,
	"expires_at" timestamp NOT NULL,
	"claimed_at" timestamp,
	"finished_at" timestamp,
	"claim_lease_owner" text,
	"claim_lease_expires_at" timestamp,
	CONSTRAINT "ready_pool_pair_networkId_unique" UNIQUE("network_id")
);
--> statement-breakpoint
CREATE TABLE "ready_pool_settings" (
	"environment" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"max_pairs" integer DEFAULT 4 NOT NULL,
	"max_hourly_cents" integer DEFAULT 50 NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp,
	"last_reconciled_at" timestamp,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "ready_pool_box" ADD CONSTRAINT "ready_pool_box_pair_id_ready_pool_pair_id_fk" FOREIGN KEY ("pair_id") REFERENCES "public"."ready_pool_pair"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ready_pool_pair" ADD CONSTRAINT "ready_pool_pair_config_id_ready_pool_config_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."ready_pool_config"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ready_pool_box_role" ON "ready_pool_box" USING btree ("pair_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "ready_pool_config_placement" ON "ready_pool_config" USING btree ("environment","size","location");--> statement-breakpoint
CREATE INDEX "ready_pool_event_window" ON "ready_pool_event" USING btree ("environment","created_at");--> statement-breakpoint
CREATE INDEX "ready_pool_available" ON "ready_pool_pair" USING btree ("environment","state","size","location");--> statement-breakpoint
CREATE UNIQUE INDEX "ready_pool_org_claim" ON "ready_pool_pair" USING btree ("environment","organization_id");