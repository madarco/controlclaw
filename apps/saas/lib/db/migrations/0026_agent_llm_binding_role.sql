ALTER TABLE "agent_llm_binding" ADD COLUMN "role" text;--> statement-breakpoint
WITH ranked AS (
	SELECT "id", row_number() OVER (PARTITION BY "vm_id" ORDER BY "is_primary" DESC, "created_at" ASC, "id" ASC) AS rn
	FROM "agent_llm_binding"
	WHERE "state" <> 'removed'
)
UPDATE "agent_llm_binding" b
	SET "role" = CASE ranked.rn WHEN 1 THEN 'primary' WHEN 2 THEN 'secondary' ELSE NULL END,
		"state" = CASE WHEN ranked.rn > 2 THEN 'removed' ELSE b."state" END
	FROM ranked
	WHERE b."id" = ranked."id";--> statement-breakpoint
CREATE UNIQUE INDEX "agent_llm_binding_vm_role" ON "agent_llm_binding" USING btree ("vm_id","role");--> statement-breakpoint
ALTER TABLE "agent_llm_binding" DROP COLUMN "is_primary";
