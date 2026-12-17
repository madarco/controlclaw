CREATE TABLE "cloud_setup" (
	"id" text PRIMARY KEY NOT NULL,
	"install_id" text NOT NULL,
	"no_access_key_name" text,
	"no_access_key_id" integer,
	"default_firewall_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
