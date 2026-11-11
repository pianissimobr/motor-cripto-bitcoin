ALTER TABLE "payment_requests" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "payer_name" text;--> statement-breakpoint
ALTER TABLE "payment_requests" ADD COLUMN "payer_email" text;--> statement-breakpoint
ALTER TABLE "pix_charges" ADD COLUMN "payer_email" text;