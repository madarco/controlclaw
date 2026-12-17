import { baseImageRebuildRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { handleAnsiblePush } from "@/app/(vm)/lib/ansible-push.server";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return handleAnsiblePush(request, async (data, delivery) => jobs.send({
    ...baseImageRebuildRequested.create(data),
    ...(delivery ? { id: `ansible-push-${delivery}` } : {}),
  }));
}
