import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { doctorUnavailable, ownRestartFailed, type OpenClawDoctorRun, type OpenClawDoctorView } from "./openclaw-doctor";
import { reasonOf, setStopReason } from "./stop-reason.server";
import { getVmOpenClawDoctor, startVmOpenClawDoctor } from "./vm-command";

/**
 * Run OpenClaw doctor (docs/features/agent-doctor.md, "Run OpenClaw doctor"): the console asks the
 * agent's vm-agent, which stops OpenClaw, runs `openclaw doctor --fix --non-interactive` and starts
 * it again. The console stores nothing of the output: it passes the box's answer on to the reader.
 * No confirmation code: it is a Restart with OpenClaw's safe migrations in between, and the agent's
 * own user can run it anyway (docs/features/stop-reasons.md#why-no-code).
 */

type Row = typeof vm.$inferSelect;

/** What the box says, checked: it is the box's word, and the output goes to a browser. */
const runSchema = z.object({
  phase: z.enum(["running", "done", "failed"]),
  startedAt: z.string().max(40),
  endedAt: z.string().max(40).nullable().optional(),
  ok: z.boolean().nullable().optional(),
  started: z.boolean().nullable().optional(),
  error: z.string().max(2000).nullable().optional(),
  output: z.string().max(40_000).optional(),
});

function parseRun(raw: unknown): OpenClawDoctorRun | null {
  const r = runSchema.safeParse(raw);
  if (!r.success) return null;
  const v = r.data;
  const run: OpenClawDoctorRun = { phase: v.phase, startedAt: v.startedAt, endedAt: v.endedAt ?? null, ok: v.ok ?? null, started: v.started ?? null, error: v.error ?? null, output: v.output ?? "" };
  return ownRestartFailed(run) ? { ...run, ownRestartFailed: true } : run;
}

export async function startOpenClawDoctor(row: Row, actorUserId: string): Promise<OpenClawDoctorView> {
  const unavailable = doctorUnavailable(row);
  if (unavailable) throw new ORPCError("PRECONDITION_FAILED", { message: unavailable });
  let answer;
  try {
    answer = await startVmOpenClawDoctor(row);
  } catch (error) {
    throw new Error("The agent did not answer. Try again in a minute.", { cause: error });
  }
  if (!answer.ok) throw new ORPCError("CONFLICT", { message: answer.error ?? "OpenClaw doctor could not start on this agent." });
  // OpenClaw is about to stop: the card says why, and the problems check does not count it.
  await setStopReason(row.id, reasonOf("doctor", "openclaw"));
  if (row.organizationId) await emit({ type: "vm.openclaw_doctor", organizationId: row.organizationId, actorUserId, payload: { vmId: row.id, name: row.name } });
  return { available: false, unavailable: "OpenClaw doctor is running.", run: parseRun(answer.run) };
}

export async function readOpenClawDoctor(row: Row): Promise<OpenClawDoctorView> {
  const unavailable = doctorUnavailable(row);
  if (row.status !== "running" || unavailable) return { available: false, unavailable, run: null };
  let run: OpenClawDoctorRun | null = null;
  try {
    run = parseRun((await getVmOpenClawDoctor(row)).run);
  } catch {
    return { available: false, unavailable: "The agent did not answer. Try again in a minute.", run: null };
  }
  // A run that ended takes its reason with it.
  if (run?.phase !== "running" && row.stopReason?.kind === "doctor") {
    await db.update(vm).set({ stopReason: null }).where(and(eq(vm.id, row.id), sql`${vm.stopReason}->>'kind' = 'doctor'`));
  }
  if (run?.phase === "running") return { available: false, unavailable: "OpenClaw doctor is running.", run };
  return { available: true, unavailable: null, run };
}
