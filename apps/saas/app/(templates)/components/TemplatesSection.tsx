import { getSession } from "@/lib/auth";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { TemplatesTabs } from "./TemplatesTabs";

/** The layout of `/dashboard/templates`, `/dashboard/skills` and `/dashboard/notes`: the shared tab strip, then the page. */
export async function TemplatesSection({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  return (
    <>
      <TemplatesTabs canOpenTemplates={mayApply(session.memberRole)} />
      {children}
    </>
  );
}
