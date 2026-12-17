import { requirePagePermission } from "@/lib/page-guard";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { brainClientRequestInput } from "../lib/brain.schema";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { runGetBrain } from "../lib/brain.server";
import { readSignIn } from "../lib/brain-clients.server";
import { BrainConnect } from "./BrainConnect";

/**
 * /dashboard/brain/connect — where the brain sends the browser when an outside AI app signs in
 * (T-219). The link carries the sign-in's id and the brain's hostname; the app's name and site are
 * read from the brain.
 * Any member may ask for approval; an owner or admin types the firewall's code.
 */
export default async function BrainConnectPage({ searchParams }: { searchParams: Promise<{ req?: string; brain?: string }> }) {
  const session = await requirePagePermission("viewAgents");
  const q = await searchParams;
  const req = q.req ?? "";
  const brainHost = (q.brain ?? "").toLowerCase();
  // The link also carries the app's name and site, but anyone can write a link: they are read from
  // the brain itself, below.
  let name = "";
  let site = "";
  let approved = false;
  let refusal: string | null = null;
  if (!brainClientRequestInput.shape.req.safeParse(req).success || !brainClientRequestInput.shape.brainHost.safeParse(brainHost).success) {
    refusal = "This link is incomplete. Start again in the app you were connecting.";
  } else {
    const view = await runGetBrain(session.organizationId, session.memberRole);
    const box = view.brain?.box ? await db.query.vm.findFirst({ where: and(eq(vm.id, view.brain.box.id), eq(vm.organizationId, session.organizationId)) }) : null;
    if (!view.brain?.box || !box) refusal = "Your organization has no brain. Switch to the organization the brain belongs to and open the link again.";
    else if (!view.brain.mcpUrl) refusal = "The brain can’t take outside apps yet: update it from the Brain page first, or start it if it is stopped.";
    else if (!view.brain.mcpUrl.startsWith(`https://${brainHost}/`)) refusal = "This sign-in is for another organization’s brain. Switch to that organization and open the link again.";
    else {
      const signIn = await readSignIn(box, req);
      if (!signIn) refusal = "This sign-in has expired, or the brain could not be reached. Start again in the app you were connecting.";
      else ({ name, site, approved = false } = signIn);
    }
  }
  return (
    <ConsolePage>
      <BrainConnect req={req} brainHost={brainHost} name={name} site={site} approvedOnBrain={approved} refusal={refusal} canConfirm={hasPermission(session.memberRole as MemberRole, "manageAgents")} />
    </ConsolePage>
  );
}
