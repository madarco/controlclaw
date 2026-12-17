import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getSession } from "@/lib/auth";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { runGetAgentBackups } from "../lib/backups.server";
import { BackupsPanel } from "./BackupsPanel";

/** `/dashboard/agents/[id]/backups`: this agent's backups, and putting one back. */
export default async function BackupsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  let initial;
  try {
    initial = await runGetAgentBackups(session.organizationId, { userId: session.userId, memberRole: session.memberRole ?? "" }, id);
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
        serifAccent="backups"
        sub="Encrypted on the box before they leave it."
      />
      <BackupsPanel initial={initial} />
    </div>
  );
}
