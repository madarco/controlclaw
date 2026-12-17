CREATE TABLE "contact_rate_limit" (
	"id" text PRIMARY KEY NOT NULL,
	"ip_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "contact_rate_limit_ip_created_idx" ON "contact_rate_limit" USING btree ("ip_hash","created_at");