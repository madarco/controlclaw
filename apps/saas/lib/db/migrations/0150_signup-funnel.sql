CREATE TABLE "signup_event" (
	"id" text PRIMARY KEY NOT NULL,
	"journey_id" text NOT NULL,
	"step" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"inferred" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signup_journey" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"organization_id" text,
	"ip_hash" text,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"furthest_step" text NOT NULL,
	"last_step" text NOT NULL,
	"furthest_at" timestamp DEFAULT now() NOT NULL,
	"last_event_at" timestamp DEFAULT now() NOT NULL,
	"inferred" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "signup_event" ADD CONSTRAINT "signup_event_journey_id_signup_journey_id_fk" FOREIGN KEY ("journey_id") REFERENCES "public"."signup_journey"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signup_journey" ADD CONSTRAINT "signup_journey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signup_journey" ADD CONSTRAINT "signup_journey_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signup_event_journey_created_idx" ON "signup_event" USING btree ("journey_id","created_at");--> statement-breakpoint
CREATE INDEX "signup_event_step_created_idx" ON "signup_event" USING btree ("step","created_at");--> statement-breakpoint
CREATE INDEX "signup_event_request_idx" ON "signup_event" USING btree (("detail"->>'requestId')) WHERE step = 'email_link_sent';--> statement-breakpoint
CREATE INDEX "signup_journey_started_idx" ON "signup_journey" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "signup_journey_user_idx" ON "signup_journey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "signup_journey_org_idx" ON "signup_journey" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "signup_journey_ip_started_idx" ON "signup_journey" USING btree ("ip_hash","started_at");