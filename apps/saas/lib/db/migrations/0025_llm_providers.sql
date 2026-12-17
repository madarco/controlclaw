CREATE TYPE "public"."llm_provider" AS ENUM('openai', 'openai_codex', 'anthropic', 'google', 'openrouter');--> statement-breakpoint
CREATE TABLE "agent_llm_binding" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"model" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"box_status" jsonb,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_change" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"vm_id" text,
	"credential_id" text,
	"provider" "llm_provider" NOT NULL,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"tofu" boolean DEFAULT false NOT NULL,
	"sent_via" text,
	"attempts_left" integer,
	"expires_at" timestamp,
	"command_id" text,
	"login_ciphertext" text,
	"login_user_code" text,
	"login_verify_url" text,
	"login_interval_ms" integer,
	"login_last_poll_at" timestamp,
	"error" text,
	"requested_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_credential" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"provider" "llm_provider" NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"hint" text,
	"placeholder" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"mode" text DEFAULT 'placeholder' NOT NULL,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_llm_binding" ADD CONSTRAINT "agent_llm_binding_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_llm_binding" ADD CONSTRAINT "agent_llm_binding_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_llm_binding" ADD CONSTRAINT "agent_llm_binding_credential_id_llm_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."llm_credential"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_change" ADD CONSTRAINT "llm_change_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_change" ADD CONSTRAINT "llm_change_vm_id_vm_id_fk" FOREIGN KEY ("vm_id") REFERENCES "public"."vm"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_change" ADD CONSTRAINT "llm_change_credential_id_llm_credential_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."llm_credential"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "llm_credential" ADD CONSTRAINT "llm_credential_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_llm_binding_vm_credential" ON "agent_llm_binding" USING btree ("vm_id","credential_id");--> statement-breakpoint
CREATE INDEX "agent_llm_binding_org_idx" ON "agent_llm_binding" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "llm_change_org_status_idx" ON "llm_change" USING btree ("organization_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "llm_credential_org_provider" ON "llm_credential" USING btree ("organization_id","provider");