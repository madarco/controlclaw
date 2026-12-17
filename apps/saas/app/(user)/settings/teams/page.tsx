import { requirePagePermission } from "@/lib/page-guard";
import { Metadata } from "next";
import { TeamsPage } from "../../components/TeamsPage";

export const metadata: Metadata = {
  title: "Teams",
  description: "Manage your organization teams",
};

export default async function TeamsSettingsPage() {
  await requirePagePermission("viewTeamsPage", "/settings/profile");

  return <TeamsPage />;
}
