CREATE TABLE "docker_host" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"address" text,
	"port" integer,
	"ssh_user" text,
	"key_ciphertext" text,
	"key_iv" text,
	"key_auth_tag" text,
	"public_key" text,
	"host_key" text,
	"host_key_trusted_by" text,
	"host_key_trusted_at" timestamp,
	"last_check" jsonb,
	"last_checked_at" timestamp,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "docker_host" ADD CONSTRAINT "docker_host_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docker_host" ADD CONSTRAINT "docker_host_host_key_trusted_by_user_id_fk" FOREIGN KEY ("host_key_trusted_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docker_host" ADD CONSTRAINT "docker_host_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "docker_host_org_idx" ON "docker_host" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "docker_host_one_local" ON "docker_host" USING btree ("organization_id") WHERE "docker_host"."kind" = 'local';--> statement-breakpoint
CREATE UNIQUE INDEX "docker_host_one_ssh" ON "docker_host" USING btree ("organization_id","address","port","ssh_user") WHERE "docker_host"."kind" = 'ssh';