CREATE TABLE "job" (
	"id" text PRIMARY KEY NOT NULL,
	"function_id" text NOT NULL,
	"event_name" text NOT NULL,
	"event_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"starts" integer DEFAULT 0 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"concurrency_key" text,
	"concurrency_limit" integer,
	"singleton_key" text,
	"steps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"owner" text,
	"locked_until" timestamp with time zone,
	"result" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "job_function_event_idx" ON "job" USING btree ("function_id","event_id");--> statement-breakpoint
CREATE INDEX "job_state_run_after_idx" ON "job" USING btree ("state","run_after");--> statement-breakpoint
CREATE INDEX "job_concurrency_idx" ON "job" USING btree ("concurrency_key","state");