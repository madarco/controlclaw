CREATE TABLE "rule_hourly" (
	"organization_id" text NOT NULL,
	"vm_id" text DEFAULT '' NOT NULL,
	"hour" timestamp NOT NULL,
	"rule_type" text NOT NULL,
	"rule_key" text NOT NULL,
	"outcome" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"last_at" timestamp NOT NULL,
	"name" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "rule_hourly_org_vm_hour_rule_outcome" ON "rule_hourly" USING btree ("organization_id","vm_id","hour","rule_type","rule_key","outcome");--> statement-breakpoint
CREATE INDEX "rule_hourly_org_hour_idx" ON "rule_hourly" USING btree ("organization_id","hour");--> statement-breakpoint
-- Backfill from the raw rows still kept (30 days), with the ingest's rules (app/(security)/lib/rule-metrics.ts).
-- Messages: the content-rule lines, by rule id; a Send or Don't send and a check that could not run are not counted.
INSERT INTO "rule_hourly" ("organization_id", "vm_id", "hour", "rule_type", "rule_key", "outcome", "count", "last_at", "name")
SELECT
	"organization_id",
	coalesce("vm_id", ''),
	date_trunc('hour', "occurred_at"),
	'messages',
	"detail"->>'rule',
	CASE "detail"->>'action' WHEN 'block' THEN 'blocked' WHEN 'hold' THEN 'held' ELSE 'recorded' END,
	count(*)::int,
	max("occurred_at"),
	max("detail"->>'name')
FROM "agent_activity"
WHERE "source" = 'content_rule' AND "detail"->>'action' IN ('block', 'hold', 'log') AND coalesce("detail"->>'rule', 'error') <> 'error'
GROUP BY 1, 2, 3, 5, 6
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Websites: the record's label matched to the organization's one rule with that name (or domain, for a
-- rule with no name); no label is "Every other site"; a label that is no rule (the firewall's own) is not
-- counted. Email: a refused or asked send. A residential flow's later records (`#n`) are the same request.
INSERT INTO "rule_hourly" ("organization_id", "vm_id", "hour", "rule_type", "rule_key", "outcome", "count", "last_at")
SELECT "organization_id", "vm_id", "hour", "rule_type", "rule_key", "status", count(*)::int, max("occurred_at")
FROM (
	SELECT
		a."organization_id",
		coalesce(a."vm_id", '') AS "vm_id",
		date_trunc('hour', a."occurred_at") AS "hour",
		a."occurred_at",
		a."status",
		CASE WHEN a."detail"->>'rule' = 'email' THEN 'email' ELSE 'websites' END AS "rule_type",
		CASE
			-- Only what the email rules decided: an ask, or a refusal for one of their reasons, not the firewall failing.
			WHEN a."detail"->>'rule' = 'email' THEN CASE WHEN a."status" = 'asked' OR a."detail"->>'emailReason' IN ('not_allowed', 'sending_off', 'hourly_limit', 'daily_limit', 'no_recipients', 'too_many_recipients') THEN 'out' END
			WHEN coalesce(a."detail"->>'rule', '') = '' THEN 'default'
			ELSE s."id"
		END AS "rule_key"
	FROM "agent_activity" a
	LEFT JOIN (
		SELECT "organization_id", coalesce(nullif("name", ''), "match_domain") AS "label", min("id") AS "id"
		FROM "egress_rule"
		GROUP BY 1, 2
		HAVING count(*) = 1
	) s ON s."organization_id" = a."organization_id" AND s."label" = a."detail"->>'rule'
	WHERE a."source" = 'egress' AND a."status" IN ('allowed', 'asked', 'blocked') AND a."dedupe_key" NOT LIKE '%#%'
		AND NOT (a."detail"->>'rule' = 'email' AND a."status" = 'allowed')
) "rows"
WHERE "rule_key" IS NOT NULL
GROUP BY 1, 2, 3, 4, 5, 6
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Integrations: the call lines the rules decided, by the rule's name (the firewall sent no id then); a run that
-- followed an ask, a held call sent on, and the gate's own refusals are not counted.
INSERT INTO "rule_hourly" ("organization_id", "vm_id", "hour", "rule_type", "rule_key", "outcome", "count", "last_at", "name")
SELECT
	"organization_id",
	coalesce("vm_id", ''),
	date_trunc('hour', "occurred_at"),
	'apps',
	CASE WHEN "detail"->>'by' = 'default' THEN 'default' ELSE 'name:' || ("detail"->>'rule') END,
	"detail"->>'decision',
	count(*)::int,
	max("occurred_at"),
	max(CASE WHEN "detail"->>'by' = 'app_rule' THEN "detail"->>'rule' END)
FROM "agent_activity"
WHERE "source" = 'connector_run' AND "detail"->>'decision' IN ('allowed', 'asked', 'blocked')
	AND ("detail"->>'by' = 'default' OR ("detail"->>'by' = 'app_rule' AND coalesce("detail"->>'rule', '') <> ''))
	AND NOT ("detail" ? 'follows') AND coalesce("detail"->>'released', 'false') <> 'true'
GROUP BY 1, 2, 3, 5, 6
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Auto approve: the requests of the last 30 days, by the one rule with the name they kept; the rest went to a
-- person ("Every other request"). The outcome is the rule's action now: what a request's status says
-- includes a person's answer.
INSERT INTO "rule_hourly" ("organization_id", "vm_id", "hour", "rule_type", "rule_key", "outcome", "count", "last_at")
SELECT
	p."organization_id",
	coalesce(p."vm_id", ''),
	date_trunc('hour', p."created_at"),
	'auto',
	coalesce(r."id", 'default'),
	CASE r."effect" WHEN 'allow' THEN 'allowed' WHEN 'block' THEN 'blocked' ELSE 'asked' END,
	count(*)::int,
	max(p."created_at")
FROM "permission_request" p
LEFT JOIN (
	SELECT "organization_id", "name", min("id") AS "id", min("effect") AS "effect"
	FROM "security_rule"
	GROUP BY 1, 2
	HAVING count(*) = 1
) r ON r."organization_id" = p."organization_id" AND r."name" = p."rule"
WHERE p."created_at" > now() - interval '30 days' AND p."kind" NOT IN ('settings_change', 'meeting_request', 'app_call')
GROUP BY 1, 2, 3, 5, 6
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Last, after the backfill: altering permission_request and adding the foreign key take locks on
-- permission_request and organization, and every pending migration runs in one transaction, so done
-- first they would hold those locks for the whole backfill.
ALTER TABLE "permission_request" ADD COLUMN "rule_id" text;--> statement-breakpoint
ALTER TABLE "rule_hourly" ADD CONSTRAINT "rule_hourly_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
