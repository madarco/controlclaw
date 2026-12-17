ALTER TABLE "egress_rule" ADD COLUMN "exit_country" text;--> statement-breakpoint
ALTER TABLE "residential_exit" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "residential_exit" ADD COLUMN "observed_exit_country" text;