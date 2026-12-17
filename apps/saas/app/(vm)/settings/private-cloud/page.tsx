import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requirePagePermission } from "@/lib/page-guard";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { PrivateCloudPage } from "../../components/PrivateCloudPage";

export const metadata: Metadata = {
  title: "Private cloud",
  description: "Run agents in Docker on your own servers",
};

/** A self-hosted console only (docs/features/private-cloud.md): the cloud has no such page. */
export default async function PrivateCloudRoute() {
  if (!dockerAgentsEnabled()) notFound();
  await requirePagePermission("manageFirewall", "/dashboard");
  return <PrivateCloudPage />;
}
