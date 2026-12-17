CREATE TABLE "exit_allowance" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"included_bytes" bigint DEFAULT 0 NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"purchased_bytes" bigint DEFAULT 0 NOT NULL,
	"period_start" timestamp DEFAULT now() NOT NULL,
	"token_id" text,
	"token_hint" text,
	"token_state" text DEFAULT 'off' NOT NULL,
	"pending_token_id" text,
	"pending_token_hint" text,
	"revoked_token_id" text,
	"last_error" text,
	"last_report_at" timestamp,
	"alerted_percent" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exit_credit_purchase" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"stripe_session_id" text NOT NULL,
	"gigabytes" bigint NOT NULL,
	"bytes" bigint NOT NULL,
	"amount_cents" bigint NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"requested_by_user_id" text,
	"credited_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "exit_credit_purchase_stripe_session_id_unique" UNIQUE("stripe_session_id")
);
--> statement-breakpoint
CREATE TABLE "exit_usage_report" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"relay" text NOT NULL,
	"bytes" bigint NOT NULL,
	"hour" timestamp NOT NULL,
	"received_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "exit_allowance" ADD CONSTRAINT "exit_allowance_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exit_credit_purchase" ADD CONSTRAINT "exit_credit_purchase_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exit_usage_report" ADD CONSTRAINT "exit_usage_report_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "exit_credit_purchase_org_idx" ON "exit_credit_purchase" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "exit_usage_report_org_idx" ON "exit_usage_report" USING btree ("organization_id","hour");