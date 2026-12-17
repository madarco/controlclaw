CREATE TABLE "cron_lease" (
	"job" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"acquired_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL
);
