CREATE TABLE "drive_account" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"account_label" text,
	"scope" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drive_assignment" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"folder_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drive_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"folder_row_id" text,
	"account_id" text,
	"kind" text NOT NULL,
	"scope" text,
	"previous_name" text,
	"previous_mode" text,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"error" text,
	"command_id" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drive_folder" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"account_id" text NOT NULL,
	"folder_id" text NOT NULL,
	"name" text NOT NULL,
	"mode" text DEFAULT 'ro' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drive_mount_state" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"folder_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"mounted" boolean DEFAULT false NOT NULL,
	"active" text,
	"cache_bytes" bigint,
	"queued_uploads" integer,
	"errored_files" integer,
	"out_of_space" boolean,
	"last_error" text,
	"reported_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "drive_seen_at" timestamp;--> statement-breakpoint
ALTER TABLE "drive_account" ADD CONSTRAINT "drive_account_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_assignment" ADD CONSTRAINT "drive_assignment_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_assignment" ADD CONSTRAINT "drive_assignment_folder_id_drive_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."drive_folder"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_assignment" ADD CONSTRAINT "drive_assignment_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_change" ADD CONSTRAINT "drive_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_change" ADD CONSTRAINT "drive_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_change" ADD CONSTRAINT "drive_change_folder_row_id_drive_folder_id_fk" FOREIGN KEY ("folder_row_id") REFERENCES "public"."drive_folder"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_change" ADD CONSTRAINT "drive_change_account_id_drive_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."drive_account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_folder" ADD CONSTRAINT "drive_folder_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_folder" ADD CONSTRAINT "drive_folder_account_id_drive_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."drive_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_mount_state" ADD CONSTRAINT "drive_mount_state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_mount_state" ADD CONSTRAINT "drive_mount_state_folder_id_drive_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."drive_folder"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drive_mount_state" ADD CONSTRAINT "drive_mount_state_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "drive_account_org_idx" ON "drive_account" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "drive_assignment_folder_vm" ON "drive_assignment" USING btree ("folder_id","vm_id");--> statement-breakpoint
CREATE INDEX "drive_assignment_org_idx" ON "drive_assignment" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "drive_assignment_vm_idx" ON "drive_assignment" USING btree ("vm_id");--> statement-breakpoint
CREATE INDEX "drive_change_org_idx" ON "drive_change" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "drive_folder_org_name" ON "drive_folder" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "drive_folder_org_folder" ON "drive_folder" USING btree ("organization_id","folder_id");--> statement-breakpoint
CREATE INDEX "drive_folder_org_idx" ON "drive_folder" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "drive_mount_state_folder_vm" ON "drive_mount_state" USING btree ("folder_id","vm_id");--> statement-breakpoint
CREATE INDEX "drive_mount_state_org_idx" ON "drive_mount_state" USING btree ("organization_id");