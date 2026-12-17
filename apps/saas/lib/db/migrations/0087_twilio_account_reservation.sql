ALTER TABLE "phone_account" ADD COLUMN "account_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "phone_account_key_unique" ON "phone_account" USING btree ("account_key");