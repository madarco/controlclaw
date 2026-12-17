CREATE TABLE "gateway_key_namespace" (
	"id" text PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
