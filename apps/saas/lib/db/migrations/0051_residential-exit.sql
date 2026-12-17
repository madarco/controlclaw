CREATE TYPE "public"."egress_exit" AS ENUM('firewall', 'residential');--> statement-breakpoint
CREATE TABLE "residential_exit" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"scheme" text DEFAULT 'http' NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"username_template" text NOT NULL,
	"password_template" text NOT NULL,
	"username_hint" text,
	"sticky" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"cap_bytes" bigint,
	"last_check_at" timestamp,
	"last_check_ok" boolean,
	"observed_exit_ip" text,
	"last_check_error" text,
	"usage_month" text,
	"bytes_in" bigint DEFAULT 0 NOT NULL,
	"bytes_out" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "residential_exit_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"desired" jsonb,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "egress_rule" ADD COLUMN "exit" "egress_exit" DEFAULT 'firewall' NOT NULL;--> statement-breakpoint
ALTER TABLE "residential_exit" ADD CONSTRAINT "residential_exit_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residential_exit_change" ADD CONSTRAINT "residential_exit_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "residential_exit_change_org_idx" ON "residential_exit_change" USING btree ("organization_id","created_at");