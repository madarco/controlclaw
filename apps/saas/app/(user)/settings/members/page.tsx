import { requirePagePermission } from "@/lib/page-guard";
import { Metadata } from "next";
import { MembersPage } from "../../components/MembersPage";

export const metadata: Metadata = {
  title: "Members",
  description: "Manage your organization members",
};

export default async function MembersSettingsPage() {
  await requirePagePermission("viewMembersPage", "/settings/profile");

  return <MembersPage />;
}
