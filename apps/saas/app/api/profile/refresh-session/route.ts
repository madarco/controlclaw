import { NextResponse } from "next/server";
import { auth, getSession } from "@/lib/auth";
import { headers } from "next/headers";

/**
 * Forces a session refresh by getting fresh session data that bypasses cookie cache.
 * Call this after updating user profile (name, avatar, etc.) to ensure
 * all components see the updated data.
 */
export async function POST() {
  try {
    const session = await getSession();
    
    // Get fresh session data from the database, bypassing cookie cache
    // by using the internal auth API which can access fresh data
    const freshSession = await auth.api.getSession({
      headers: await headers(),
      query: {
        // This tells better-auth to bypass the cookie cache
        disableCookieCache: true,
      },
    });

    if (!freshSession) {
      return NextResponse.json({ error: "No active session" }, { status: 401 });
    }

    return NextResponse.json({
      success: true,
      user: freshSession.user,
    });
  } catch (error) {
    console.error("Error refreshing session:", error);
    return NextResponse.json({ error: "Failed to refresh session" }, { status: 500 });
  }
}
