import { cronRoute } from "@/app/(cron)/lib/run.server";

// Written by `pnpm cron sync` from app/(cron)/lib/jobs.ts: change the job there, not here.
export const maxDuration = 300;
export const GET = cronRoute("permission-requests-expire");
