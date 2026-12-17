CREATE TABLE "doctor_event" (
	"session_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "doctor_session" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"firewall_vm_id" text NOT NULL,
	"cli" text NOT NULL,
	"credential_id" text NOT NULL,
	"model" text NOT NULL,
	"problem" text NOT NULL,
	"state" text DEFAULT 'proposed' NOT NULL,
	"summary" text NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"code_expires_at" timestamp,
	"command_id" text,
	"end_reason" text,
	"created_by" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"ends_at" timestamp,
	"ended_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "doctor_ssh_key" jsonb;--> statement-breakpoint
ALTER TABLE "doctor_event" ADD CONSTRAINT "doctor_event_session_id_doctor_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."doctor_session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctor_session" ADD CONSTRAINT "doctor_session_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctor_session" ADD CONSTRAINT "doctor_session_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doctor_session" ADD CONSTRAINT "doctor_session_firewall_vm_id_vm_id_fk" FOREIGN KEY ("firewall_vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "doctor_event_session_seq" ON "doctor_event" USING btree ("session_id","seq");--> statement-breakpoint
CREATE INDEX "doctor_session_org_idx" ON "doctor_session" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "doctor_session_active_agent" ON "doctor_session" USING btree ("vm_id") WHERE "doctor_session"."state" in ('proposed', 'running');