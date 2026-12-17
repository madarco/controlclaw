import { NextRequest, NextResponse } from "next/server";
import { put, del } from "@vercel/blob";
import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { eq } from "drizzle-orm";
import { MAX_FILE_SIZE, ALLOWED_IMAGE_TYPES, generateUploadFilename } from "@/lib/uploads";

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();

    const formData = await request.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    // Validate file size
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: `File size exceeds ${MAX_FILE_SIZE / (1024 * 1024)}MB limit` },
        { status: 400 }
      );
    }

    // Validate file type
    if (!ALLOWED_IMAGE_TYPES.includes(file.type as (typeof ALLOWED_IMAGE_TYPES)[number])) {
      return NextResponse.json(
        { error: `Invalid file type. Allowed types: ${ALLOWED_IMAGE_TYPES.map((t) => t.split("/")[1]).join(", ")}` },
        { status: 400 }
      );
    }

    // Get current user to check for existing avatar
    const currentUser = await db.query.user.findFirst({
      where: eq(user.id, session.userId),
      columns: { image: true },
    });

    // Delete old avatar from Vercel Blob if it exists and is a blob URL
    if (currentUser?.image && currentUser.image.includes("vercel-storage.com")) {
      try {
        await del(currentUser.image);
      } catch (error) {
        // Log but don't fail if deletion fails
        console.error("Failed to delete old avatar:", error);
      }
    }

    // Generate unique filename
    const filename = generateUploadFilename(file.name, session.userId);

    // Upload to Vercel Blob
    const blob = await put(filename, file, {
      access: "public",
      addRandomSuffix: false,
    });

    // Update user's image in database
    const [updatedUser] = await db
      .update(user)
      .set({
        image: blob.url,
        updatedAt: new Date(),
      })
      .where(eq(user.id, session.userId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      });

    if (!updatedUser) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({
      url: blob.url,
      user: updatedUser,
    });
  } catch (error) {
    console.error("Error uploading avatar:", error);
    return NextResponse.json({ error: "Failed to upload avatar" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const session = await getSession();

    // Get current user's avatar
    const currentUser = await db.query.user.findFirst({
      where: eq(user.id, session.userId),
      columns: { image: true },
    });

    // Delete from Vercel Blob if it exists and is a blob URL
    if (currentUser?.image && currentUser.image.includes("vercel-storage.com")) {
      try {
        await del(currentUser.image);
      } catch (error) {
        console.error("Failed to delete avatar from blob storage:", error);
      }
    }

    // Clear user's image in database
    const [updatedUser] = await db
      .update(user)
      .set({
        image: null,
        updatedAt: new Date(),
      })
      .where(eq(user.id, session.userId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      });

    if (!updatedUser) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    return NextResponse.json({ user: updatedUser });
  } catch (error) {
    console.error("Error deleting avatar:", error);
    return NextResponse.json({ error: "Failed to delete avatar" }, { status: 500 });
  }
}
