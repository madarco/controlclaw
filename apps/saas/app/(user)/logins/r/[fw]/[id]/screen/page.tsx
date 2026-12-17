import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";
import { LoginRequestRedirect } from "../LoginRequestRedirect";

export const metadata: Metadata = { title: "Agent’s browser", robots: NO_INDEX };

export default async function LoginRequestScreenPage({ params, searchParams }: { params: Promise<{ fw: string; id: string }>; searchParams: Promise<{ vm?: string }> }) {
  const [{ fw, id }, { vm }] = await Promise.all([params, searchParams]);
  return <LoginRequestRedirect fw={fw} id={id} screenVm={vm ?? ""} back={`/logins/r/${fw}/${id}/screen?vm=${encodeURIComponent(vm ?? "")}`} />;
}
