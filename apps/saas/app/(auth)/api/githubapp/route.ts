import { getSession } from "@/lib/auth";
import { cuidShort, db } from "@/lib/db";
import { githubInstall } from "@/lib/db/schema/github";
import { eq, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

export async function POST(req: NextRequest) {
  const body = await req.json();
  const { code, installationId } = body;

  if (!code || !installationId) {
    return NextResponse.json({ success: false, error: "Missing code or installationId" }, { status: 400 });
  }

  const session = await getSession();
  if (!session) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  // NB: one install per organization:
  await db
    .insert(githubInstall)
    .values({
      id: cuidShort(),
      organizationId: session.organizationId,
      installationId: installationId,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      set: {
        updatedAt: new Date(),
      },
      target: [githubInstall.organizationId, githubInstall.installationId],
    });
  return NextResponse.json({ success: true });
}

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const installationsCount = await db
    .select({ count: sql<number>`count(*)` })
    .from(githubInstall)
    .where(eq(githubInstall.organizationId, session.organizationId));

  if (installationsCount[0]?.count > 0) {
    // Redirect to the github app install page:
    return NextResponse.redirect(process.env.NEXT_PUBLIC_GITHUB_APP_INSTALL_URL!);
  }

  // Redirect to the return URL or home:
  const returnUrl = process.env.BETTER_AUTH_URL! + (req.nextUrl.searchParams.get("returnUrl") || "/");
  return NextResponse.redirect(returnUrl);
}
