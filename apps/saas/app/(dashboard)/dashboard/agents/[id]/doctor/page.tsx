import { redirect } from "next/navigation";
import { askDoctorHref } from "@/app/(activity)/lib/derive";

export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ finding?: string | string[] }> }) {
  const { id } = await params;
  // An old "Ask Doctor" link about a finding: the finding's page, with the dialog open.
  const finding = (await searchParams).finding;
  if (typeof finding === "string" && finding) redirect(askDoctorHref(finding));
  redirect(`/dashboard/agents/${encodeURIComponent(id)}#doctor`);
}
