-- T-91 two-factor sign-in: the `twoFactor` and `passkey` plugin tables, the flag Better Auth sets
-- on a user, and the organization-wide requirement.
--
-- Additive and re-runnable: every statement is IF NOT EXISTS, nothing is dropped or rewritten, and
-- no existing row changes meaning. Column lists come from the plugin schemas shipped in
-- better-auth 1.7.6 / @better-auth/passkey 1.7.6, which is what the app actually runs.

CREATE TABLE IF NOT EXISTS "two_factor" (
	"id" text PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp DEFAULT now(),
	"aaguid" text
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "two_factor_enabled" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "require_two_factor" boolean DEFAULT false NOT NULL;--> statement-breakpoint

-- The foreign keys are added separately so re-running the file cannot fail on an existing
-- constraint: ALTER TABLE ... ADD CONSTRAINT has no IF NOT EXISTS in Postgres.
DO $$ BEGIN
	ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fk"
		FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk"
		FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint

-- `two_factor.secret` is indexed because the plugin looks a row up by it during verification.
CREATE INDEX IF NOT EXISTS "two_factor_secret_idx" ON "two_factor" USING btree ("secret");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "two_factor_user_id_idx" ON "two_factor" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "passkey_user_id_idx" ON "passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "passkey_credential_id_idx" ON "passkey" USING btree ("credential_id");
