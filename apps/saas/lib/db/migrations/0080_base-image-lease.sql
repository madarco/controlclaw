CREATE TABLE "base_image_lease" (
	"id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"commit" text,
	"server_id" integer
);
