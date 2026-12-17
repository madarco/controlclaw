CREATE TABLE "console_tailnet" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"credential" text NOT NULL,
	"client_id" text,
	"secret_ciphertext" text NOT NULL,
	"secret_iv" text NOT NULL,
	"secret_auth_tag" text NOT NULL,
	"node_name" text NOT NULL,
	"agents_join" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'starting' NOT NULL,
	"tailnet_name" text,
	"devices_scope" boolean,
	"https_on" boolean,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_tailscale" ADD COLUMN "serve" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tailscale" ADD COLUMN "via_remote_access" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "console_tailnet" ADD CONSTRAINT "console_tailnet_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "console_tailnet" ADD CONSTRAINT "console_tailnet_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "console_tailnet_org" ON "console_tailnet" USING btree ("organization_id");