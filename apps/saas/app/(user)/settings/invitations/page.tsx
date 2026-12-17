import { requirePagePermission } from "@/lib/page-guard";
import { Metadata } from "next";
import { InvitationsPage } from "../../components/InvitationsPage";

export const metadata: Metadata = {
  title: "Invitations",
  description: "Manage organization invitations",
};

export default async function InvitationsSettingsPage() {
  await requirePagePermission("viewMembersPage", "/settings/profile");

  return <InvitationsPage />;
}
