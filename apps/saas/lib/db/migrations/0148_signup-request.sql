CREATE TABLE "signup_request" (
	"id" text PRIMARY KEY NOT NULL,
	"secret_hash" text NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"requested_by" text,
	"ip_hash" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"user_id" text
);
--> statement-breakpoint
ALTER TABLE "signup_request" ADD CONSTRAINT "signup_request_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signup_request_email_created_idx" ON "signup_request" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX "signup_request_ip_created_idx" ON "signup_request" USING btree ("ip_hash","created_at");