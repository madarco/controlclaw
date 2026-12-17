ALTER TABLE "brain" ADD COLUMN "model" text DEFAULT 'gpt-5.6-luna' NOT NULL;--> statement-breakpoint
ALTER TABLE "brain_connection" ADD COLUMN "auto_capture" boolean DEFAULT true NOT NULL;