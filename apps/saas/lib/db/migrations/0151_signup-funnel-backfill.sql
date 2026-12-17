-- Custom SQL migration file, put your code below! --
-- The sign-up funnel's backfill (apps/saas/docs/features/signup-funnel.md): one inferred journey per
-- user who has none, with the steps the database can already tell. Every row is marked inferred; a
-- step whose time is not known carries the nearest time that is, and `timeKnown: false`. The ready
-- pool's events and the first agent run are read live by the admin pages, so they are not copied.
-- Safe to run more than once: it skips users with a journey and journeys with steps.

-- organization.metadata is free text: a value that is not JSON reads as null instead of failing.
CREATE OR REPLACE FUNCTION pg_temp.cc_try_jsonb(t text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN t::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.cc_try_ts(t text) RETURNS timestamp LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN (t::timestamptz) AT TIME ZONE 'UTC';
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;
--> statement-breakpoint
INSERT INTO "signup_journey" ("id", "user_id", "organization_id", "started_at", "furthest_step", "last_step", "furthest_at", "last_event_at", "inferred")
SELECT
  'bf_' || u."id",
  u."id",
  (SELECT m."organization_id" FROM "member" m WHERE m."user_id" = u."id" ORDER BY (m."role" = 'owner') DESC, m."created_at" ASC LIMIT 1),
  u."created_at",
  '',
  'account_created',
  u."created_at",
  u."created_at",
  true
FROM "user" u
WHERE NOT EXISTS (SELECT 1 FROM "signup_journey" j WHERE j."user_id" = u."id")
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
WITH bf AS (
  SELECT
    j."id",
    j."user_id",
    j."organization_id",
    u."created_at" AS user_created,
    u."email_verified",
    u."preferences",
    coalesce(o."created_at", u."created_at") AS org_created,
    pg_temp.cc_try_jsonb(o."metadata") -> 'onboarding' AS ob
  FROM "signup_journey" j
  JOIN "user" u ON u."id" = j."user_id"
  LEFT JOIN "organization" o ON o."id" = j."organization_id"
  WHERE j."inferred" AND j."id" LIKE 'bf\_%' AND NOT EXISTS (SELECT 1 FROM "signup_event" e WHERE e."journey_id" = j."id")
),
sub AS (
  SELECT DISTINCT ON (s."reference_id") s."reference_id", s."plan", s."status", s."trial_start", s."stripe_subscription_id", s."created_at"
  FROM "subscription" s
  ORDER BY s."reference_id", s."created_at" ASC
),
box AS (
  SELECT DISTINCT ON (v."organization_id") v."organization_id", v."id", v."status", v."created_at"
  FROM "vm" v
  WHERE v."role" = 'openclaw'
  ORDER BY v."organization_id", v."created_at" ASC
)
INSERT INTO "signup_event" ("id", "journey_id", "step", "detail", "inferred", "created_at")
SELECT 'bf_account_created_' || bf."id", bf."id", 'account_created',
  jsonb_build_object('method', coalesce(
    (SELECT CASE WHEN a."provider_id" = 'credential' THEN 'email' ELSE a."provider_id" END FROM "account" a WHERE a."user_id" = bf."user_id" ORDER BY (a."provider_id" = 'credential') ASC LIMIT 1),
    'magic_link')),
  true, bf.user_created
FROM bf
UNION ALL
SELECT 'bf_email_verified_' || bf."id", bf."id", 'email_verified', jsonb_build_object('timeKnown', false), true, bf.user_created
FROM bf WHERE bf."email_verified"
UNION ALL
SELECT 'bf_agent_configured_' || bf."id", bf."id", 'agent_configured',
  jsonb_build_object('template', bf.ob -> 'agent' ->> 'template', 'size', bf.ob -> 'agent' ->> 'size', 'location', bf.ob -> 'agent' ->> 'location', 'timeKnown', false),
  true, bf.org_created
FROM bf WHERE jsonb_typeof(bf.ob -> 'agent') = 'object'
UNION ALL
SELECT 'bf_plan_selected_' || bf."id", bf."id", 'plan_selected', jsonb_build_object('plan', bf.ob -> 'plan' ->> 'name', 'timeKnown', false), true, bf.org_created
FROM bf WHERE jsonb_typeof(bf.ob -> 'plan') = 'object'
UNION ALL
SELECT 'bf_checkout_completed_' || bf."id", bf."id", 'checkout_completed',
  jsonb_build_object('plan', sub."plan", 'status', sub."status", 'trial', sub."trial_start" IS NOT NULL, 'payment', sub."stripe_subscription_id" IS NOT NULL),
  true, sub."created_at"
FROM bf JOIN sub ON sub."reference_id" = bf."organization_id"
UNION ALL
SELECT 'bf_agent_created_' || bf."id", bf."id", 'agent_created', jsonb_build_object('vmId', box."id", 'status', box."status"), true, box."created_at"
FROM bf JOIN box ON box."organization_id" = bf."organization_id"
UNION ALL
SELECT 'bf_agent_ready_' || bf."id", bf."id", 'agent_ready',
  CASE WHEN pg_temp.cc_try_ts(bf.ob ->> 'welcomeSentAt') IS NOT NULL THEN '{}'::jsonb ELSE jsonb_build_object('timeKnown', false) END,
  true, coalesce(pg_temp.cc_try_ts(bf.ob ->> 'welcomeSentAt'), box."created_at")
FROM bf LEFT JOIN box ON box."organization_id" = bf."organization_id"
WHERE pg_temp.cc_try_ts(bf.ob ->> 'welcomeSentAt') IS NOT NULL OR box."status" = 'running'
UNION ALL
SELECT 'bf_tour_finished_' || bf."id", bf."id", 'tour_finished', '{}'::jsonb, true, pg_temp.cc_try_ts(bf."preferences" -> 'tour' ->> 'completedAt')
FROM bf WHERE pg_temp.cc_try_ts(bf."preferences" -> 'tour' ->> 'completedAt') IS NOT NULL
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
UPDATE "signup_journey" j
SET "furthest_step" = f."step", "furthest_at" = f."created_at"
FROM (
  SELECT DISTINCT ON (e."journey_id") e."journey_id", e."step", e."created_at"
  FROM "signup_event" e
  WHERE e."inferred" AND array_position(ARRAY['register_viewed','signup_submitted','account_created','agent_configured','plan_selected','checkout_started','checkout_completed','agent_requested','agent_created','agent_ready']::text[], e."step") IS NOT NULL
  ORDER BY e."journey_id", array_position(ARRAY['register_viewed','signup_submitted','account_created','agent_configured','plan_selected','checkout_started','checkout_completed','agent_requested','agent_created','agent_ready']::text[], e."step") DESC
) f
WHERE f."journey_id" = j."id" AND j."inferred" AND j."furthest_step" = '';
--> statement-breakpoint
UPDATE "signup_journey" j
SET "last_step" = l."step", "last_event_at" = l."created_at"
FROM (
  SELECT DISTINCT ON (e."journey_id") e."journey_id", e."step", e."created_at"
  FROM "signup_event" e
  WHERE e."inferred"
  ORDER BY e."journey_id", e."created_at" DESC
) l
WHERE l."journey_id" = j."id" AND j."inferred"
  AND NOT EXISTS (SELECT 1 FROM "signup_event" e WHERE e."journey_id" = j."id" AND NOT e."inferred");
--> statement-breakpoint
DROP FUNCTION pg_temp.cc_try_jsonb(text);
--> statement-breakpoint
DROP FUNCTION pg_temp.cc_try_ts(text);
