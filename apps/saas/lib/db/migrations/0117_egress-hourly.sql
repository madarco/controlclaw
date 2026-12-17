CREATE TABLE "egress_hourly" (
	"organization_id" text NOT NULL,
	"vm_id" text DEFAULT '' NOT NULL,
	"hour" timestamp NOT NULL,
	"status" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"duration_ms_sum" bigint DEFAULT 0 NOT NULL,
	"duration_n" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "egress_hourly" ADD CONSTRAINT "egress_hourly_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "egress_hourly_org_vm_hour_status" ON "egress_hourly" USING btree ("organization_id","vm_id","hour","status");--> statement-breakpoint
CREATE INDEX "egress_hourly_org_hour_idx" ON "egress_hourly" USING btree ("organization_id","hour");--> statement-breakpoint
-- Backfill from the raw rows still kept (30 days). The same rule as the ingest route: a request
-- counts for the response time when it was allowed, not a tunnel, and took 25 s or less.
INSERT INTO "egress_hourly" ("organization_id", "vm_id", "hour", "status", "count", "duration_ms_sum", "duration_n")
SELECT
	"organization_id",
	"vm_id",
	"hour",
	"status",
	count(*)::int,
	coalesce(sum("ms") FILTER (WHERE "timed"), 0)::bigint,
	(count(*) FILTER (WHERE "timed"))::int
FROM (
	SELECT
		"organization_id",
		coalesce("vm_id", '') AS "vm_id",
		date_trunc('hour', "occurred_at") AS "hour",
		"status",
		"ms",
		"status" = 'allowed' AND coalesce("detail"->>'tunnel', '') <> 'true' AND "ms" BETWEEN 0 AND 25000 AS "timed"
	FROM (
		SELECT *, CASE WHEN jsonb_typeof("detail"->'durationMs') = 'number' THEN round(("detail"->>'durationMs')::numeric) END AS "ms"
		FROM "agent_activity"
		WHERE "source" = 'egress' AND "status" IN ('allowed', 'blocked', 'asked')
	) "raw"
) "rows"
GROUP BY 1, 2, 3, 4
ON CONFLICT ("organization_id", "vm_id", "hour", "status") DO NOTHING;
