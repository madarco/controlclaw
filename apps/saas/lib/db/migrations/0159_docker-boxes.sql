ALTER TYPE "public"."vm_provider" ADD VALUE 'docker';--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "docker_host_id" text;--> statement-breakpoint
ALTER TABLE "vm" ADD COLUMN "docker" jsonb;--> statement-breakpoint
ALTER TABLE "vm" ADD CONSTRAINT "vm_docker_host_id_docker_host_id_fk" FOREIGN KEY ("docker_host_id") REFERENCES "public"."docker_host"("id") ON DELETE restrict ON UPDATE no action;