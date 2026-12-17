CREATE TABLE "team_chat" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"desired" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'off' NOT NULL,
	"message" text,
	"pending" jsonb,
	"agents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"change_id" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "team_chat" ADD CONSTRAINT "team_chat_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;