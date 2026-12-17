import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getSession } from "@/lib/auth";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { runListAgentChannels } from "../lib/channels.server";
import { ChannelsPanel } from "./ChannelsPanel";

/** `/dashboard/agents/[id]/channels`: where the agent listens, set up from the console. */
export default async function ChannelsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  let initial;
  try {
    // `readBox: false`: the page is the database's answer, drawn at once. The panel asks the box
    // itself as soon as it mounts, so an agent that is asleep no longer holds the page for 12s.
    initial = await runListAgentChannels(session.organizationId, id, session.memberRole ?? "", new Date(), { readBox: false });
  } catch {
    notFound();
  }

  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <Link
        href="/dashboard/agents"
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
      >
        <ArrowLeft className="h-[14px] w-[14px]" />
        Agents
      </Link>
      <PageHead
        title={initial.vm.displayName || initial.vm.name}
        serifAccent="channels"
        sub="The channels this agent listens on. Each belongs to the organization and works with one agent at a time. Your firewall keeps the tokens, never ControlClaw’s database. Once someone is approved, every later change needs a code sent to them."
      />
      <ChannelsPanel initial={initial} />
    </div>
  );
}
