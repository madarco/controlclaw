import { redirect } from "next/navigation";

/** Meetings moved into the agent's settings, as its Meetings tab. Old links land there. */
export default async function MeetingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/dashboard/agents/${encodeURIComponent(id)}#meetings`);
}
