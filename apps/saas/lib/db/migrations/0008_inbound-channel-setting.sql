CREATE TABLE "inbound_channel_setting" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"channel_key" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"sub" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inbound_channel_setting" ADD CONSTRAINT "inbound_channel_setting_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_channel_setting_org_key_unq" ON "inbound_channel_setting" USING btree ("organization_id","channel_key");--> statement-breakpoint
CREATE INDEX "inbound_channel_setting_org_idx" ON "inbound_channel_setting" USING btree ("organization_id");