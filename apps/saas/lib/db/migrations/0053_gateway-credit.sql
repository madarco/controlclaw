CREATE TABLE "gateway_credit" (
	"id" text PRIMARY KEY NOT NULL,
	"balance_usd" double precision,
	"total_used_usd" double precision,
	"state" text DEFAULT 'unknown' NOT NULL,
	"checked_at" timestamp,
	"last_error" text,
	"alerted_state" text,
	"alerted_at" timestamp,
	"refusal_at" timestamp,
	"refusal_count" integer DEFAULT 0 NOT NULL,
	"refusal_box_id" text,
	"read_failures" integer DEFAULT 0 NOT NULL,
	"failing_since" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
