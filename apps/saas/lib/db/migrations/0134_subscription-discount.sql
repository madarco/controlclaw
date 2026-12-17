ALTER TABLE "subscription" ADD COLUMN "discount_coupon_id" text;--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "discount_promotion_code_id" text;--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "discount_code" text;--> statement-breakpoint
ALTER TABLE "subscription" ADD COLUMN "discount_end" timestamp;