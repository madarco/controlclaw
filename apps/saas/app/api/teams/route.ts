import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { db, cuid } from "@/lib/db";
import { team, teamMember } from "@/lib/db/schema/auth";
import { eq, and } from "drizzle-orm";
import { z } from "zod/v3";
import { hasPermission } from "@/lib/permissions";

const createTeamSchema = z.object({
  name: z.string().min(1, "Team name is required").max(100, "Team name too long"),
});

const updateTeamSchema = z.object({
  id: z.string().min(1, "Team ID is required"),
  name: z.string().min(1, "Team name is required").max(100, "Team name too long"),
});

/**
 * GET /api/teams - List all teams in the organization
 */
export async function GET() {
  try {
    const session = await getSession();

    // Check permission - only admin+ can view all teams
    if (!hasPermission(session.memberRole, "viewAllTeams")) {
      // For non-admin roles, only return teams they belong to
      const userTeams = await db.query.teamMember.findMany({
        where: eq(teamMember.userId, session.userId),
        with: {
          team: true,
        },
      });
      return NextResponse.json(userTeams.map((tm) => tm.team));
    }

    // Admin/Owner can see all teams
    const teams = await db.query.team.findMany({
      where: eq(team.organizationId, session.organizationId),
      orderBy: (t, { asc }) => [asc(t.createdAt)],
    });

    return NextResponse.json(teams);
  } catch (error) {
    console.error("Error fetching teams:", error);
    return NextResponse.json({ error: "Failed to fetch teams" }, { status: 500 });
  }
}

/**
 * POST /api/teams - Create a new team
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    // Check permission
    if (!hasPermission(session.memberRole, "manageTeams")) {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }

    const body = await request.json();
    const validation = createTeamSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json({ error: "Validation failed", details: validation.error.errors }, { status: 400 });
    }

    const { name } = validation.data;

    // Create the team
    const [newTeam] = await db
      .insert(team)
      .values({
        id: cuid(),
        name,
        organizationId: session.organizationId,
      })
      .returning();

    return NextResponse.json(newTeam, { status: 201 });
  } catch (error) {
    console.error("Error creating team:", error);
    return NextResponse.json({ error: "Failed to create team" }, { status: 500 });
  }
}

/**
 * PATCH /api/teams - Update a team
 */
export async function PATCH(request: NextRequest) {
  try {
    const session = await getSession();

    // Check permission
    if (!hasPermission(session.memberRole, "manageTeams")) {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }

    const body = await request.json();
    const validation = updateTeamSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json({ error: "Validation failed", details: validation.error.errors }, { status: 400 });
    }

    const { id, name } = validation.data;

    // Verify team belongs to organization
    const existingTeam = await db.query.team.findFirst({
      where: and(eq(team.id, id), eq(team.organizationId, session.organizationId)),
    });

    if (!existingTeam) {
      return NextResponse.json({ error: "Team not found" }, { status: 404 });
    }

    // Update the team
    const [updatedTeam] = await db.update(team).set({ name }).where(eq(team.id, id)).returning();

    return NextResponse.json(updatedTeam);
  } catch (error) {
    console.error("Error updating team:", error);
    return NextResponse.json({ error: "Failed to update team" }, { status: 500 });
  }
}

/**
 * DELETE /api/teams - Delete a team
 */
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();

    // Check permission
    if (!hasPermission(session.memberRole, "manageTeams")) {
      return NextResponse.json({ error: "Permission denied" }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const teamId = searchParams.get("id");

    if (!teamId) {
      return NextResponse.json({ error: "Team ID is required" }, { status: 400 });
    }

    // Verify team belongs to organization
    const existingTeam = await db.query.team.findFirst({
      where: and(eq(team.id, teamId), eq(team.organizationId, session.organizationId)),
    });

    if (!existingTeam) {
      return NextResponse.json({ error: "Team not found" }, { status: 404 });
    }

    // Check if this is the only team (can't delete the last team)
    const teamCount = await db.query.team.findMany({
      where: eq(team.organizationId, session.organizationId),
    });

    if (teamCount.length <= 1) {
      return NextResponse.json({ error: "Cannot delete the last team in the organization" }, { status: 400 });
    }

    // Delete the team (cascades to team_member)
    await db.delete(team).where(eq(team.id, teamId));

    return NextResponse.json({ success: true, message: "Team deleted" });
  } catch (error) {
    console.error("Error deleting team:", error);
    return NextResponse.json({ error: "Failed to delete team" }, { status: 500 });
  }
}
