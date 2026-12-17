CREATE TYPE "public"."vm_provider" AS ENUM('hetzner', 'aws');--> statement-breakpoint
CREATE TYPE "public"."vm_server_type" AS ENUM('cx23', 'cx33');--> statement-breakpoint
CREATE TYPE "public"."vm_status" AS ENUM('creating', 'running', 'initializing', 'starting', 'stopping', 'off', 'deleting', 'error');--> statement-breakpoint
CREATE TYPE "public"."vm_zone" AS ENUM('eu', 'usa');--> statement-breakpoint
CREATE TABLE "vm" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"provider" "vm_provider" NOT NULL,
	"status" "vm_status" NOT NULL,
	"ram_gb" integer NOT NULL,
	"zone" "vm_zone" NOT NULL,
	"server_type" "vm_server_type" NOT NULL,
	"hetzner_server_id" integer,
	"hetzner_volume_id" integer,
	"ipv4" text,
	"error_message" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vm" ADD CONSTRAINT "vm_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;