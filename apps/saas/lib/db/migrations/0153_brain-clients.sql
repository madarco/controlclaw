CREATE TABLE "brain_client" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"brain_id" text NOT NULL,
	"name" text NOT NULL,
	"site" text,
	"scope" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"access_expires_at" timestamp,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "brain_change" ALTER COLUMN "agent_vm_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_change" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "brain_change" ADD COLUMN "access_expires_at" timestamp;--> statement-breakpoint
ALTER TABLE "brain_client" ADD CONSTRAINT "brain_client_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_client" ADD CONSTRAINT "brain_client_brain_id_brain_id_fk" FOREIGN KEY ("brain_id") REFERENCES "public"."brain"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "brain_client_brain_idx" ON "brain_client" USING btree ("brain_id");--> statement-breakpoint
ALTER TABLE "brain_change" ADD CONSTRAINT "brain_change_client_id_brain_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."brain_client"("id") ON DELETE set null ON UPDATE no action;