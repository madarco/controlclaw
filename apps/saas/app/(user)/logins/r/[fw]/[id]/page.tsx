import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";
import { LoginRequestRedirect } from "./LoginRequestRedirect";

export const metadata: Metadata = { title: "Website login", robots: NO_INDEX };

export default async function LoginRequestPage({ params }: { params: Promise<{ fw: string; id: string }> }) {
  const { fw, id } = await params;
  return <LoginRequestRedirect fw={fw} id={id} back={`/logins/r/${fw}/${id}`} />;
}
