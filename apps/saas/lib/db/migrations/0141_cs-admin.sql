CREATE TABLE "blocked_card" (
	"fingerprint" text PRIMARY KEY NOT NULL,
	"brand" text,
	"last4" text,
	"organization_id" text,
	"note" text,
	"blocked_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organization_suspension" (
	"organization_id" text PRIMARY KEY NOT NULL,
	"note" text,
	"suspended_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organization_suspension" ADD CONSTRAINT "organization_suspension_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;