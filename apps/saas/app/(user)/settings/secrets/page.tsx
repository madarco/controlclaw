import { requirePagePermission } from "@/lib/page-guard";
import type { Metadata } from "next";
import { SecretsPage } from "../../components/SecretsPage";

export const metadata: Metadata = {
  title: "Secrets",
  description: "Manage organization API keys and environment secrets",
};

export default async function SecretsRoute() {
  await requirePagePermission("manageSecretsPage", "/settings/profile");

  return <SecretsPage />;
}
