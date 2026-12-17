CREATE TABLE "team_chat_channel" (
	"organization_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"name" text NOT NULL,
	"members" integer,
	"archived" boolean DEFAULT false NOT NULL,
	"last_message_at" timestamp,
	"reported_at" timestamp NOT NULL,
	CONSTRAINT "team_chat_channel_organization_id_channel_id_pk" PRIMARY KEY("organization_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "team_chat_pair" (
	"organization_id" text NOT NULL,
	"interval_start" timestamp NOT NULL,
	"from_vm_id" text NOT NULL,
	"to_vm_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "team_chat_pair_organization_id_interval_start_from_vm_id_to_vm_id_channel_id_pk" PRIMARY KEY("organization_id","interval_start","from_vm_id","to_vm_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "team_chat_stat" (
	"organization_id" text NOT NULL,
	"interval_start" timestamp NOT NULL,
	"channel_id" text NOT NULL,
	"channel_name" text NOT NULL,
	"people_msgs" integer DEFAULT 0 NOT NULL,
	"agent_msgs" integer DEFAULT 0 NOT NULL,
	"files" integer DEFAULT 0 NOT NULL,
	"mentions" integer DEFAULT 0 NOT NULL,
	"answered" integer DEFAULT 0 NOT NULL,
	"reply_ms_median" integer,
	"reply_n" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "team_chat_stat_organization_id_interval_start_channel_id_pk" PRIMARY KEY("organization_id","interval_start","channel_id")
);
--> statement-breakpoint
ALTER TABLE "team_chat" ADD COLUMN "stats_supported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "team_chat" ADD COLUMN "people" integer;--> statement-breakpoint
ALTER TABLE "team_chat" ADD COLUMN "stats_at" timestamp;--> statement-breakpoint
ALTER TABLE "team_chat_channel" ADD CONSTRAINT "team_chat_channel_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_chat_pair" ADD CONSTRAINT "team_chat_pair_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_chat_stat" ADD CONSTRAINT "team_chat_stat_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_chat_pair_interval_idx" ON "team_chat_pair" USING btree ("interval_start");--> statement-breakpoint
CREATE INDEX "team_chat_stat_interval_idx" ON "team_chat_stat" USING btree ("interval_start");