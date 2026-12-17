import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getSession } from "@/lib/auth";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { runListAgentLlm } from "../lib/llm.server";
import { AgentModelPanel } from "./AgentModelPanel";

/** `/dashboard/agents/[id]/model`: which of the organization's providers this agent answers with. */
export default async function AgentModelPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  let initial;
  try {
    // `readBox: false`: the page comes from the database at once and the panel asks the box
    // itself on mount, so a quiet agent no longer holds the whole page up.
    initial = await runListAgentLlm(session.organizationId, id, session.memberRole ?? "", new Date(), { readBox: false });
  } catch {
    notFound();
  }
  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <Link href="/dashboard/agents" className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Agents
      </Link>
      <PageHead
        title={initial.vm.displayName || initial.vm.name}
        serifAccent="model"
        sub="Choose the AI provider and model this agent answers with. You set up providers once for the whole organization."
      />
      <AgentModelPanel initial={initial} />
    </div>
  );
}
