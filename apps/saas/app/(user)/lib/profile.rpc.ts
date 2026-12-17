import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { updateProfileSchema } from "./profile.schema";

const getProfile = authedProcedure.handler(async ({ context }) => {
  const userData = await db.query.user.findFirst({
    where: eq(user.id, context.session.userId),
    columns: {
      id: true,
      name: true,
      email: true,
      image: true,
      createdAt: true,
    },
  });

  if (!userData) {
    throw new ORPCError("NOT_FOUND", { message: "ControlClaw can’t find your account. Sign in again." });
  }

  return userData;
});

const updateProfile = authedProcedure
  .input(updateProfileSchema)
  .handler(async ({ input, context }) => {
    const [updatedUser] = await db
      .update(user)
      .set({
        name: input.name.trim(),
        updatedAt: new Date(),
      })
      .where(eq(user.id, context.session.userId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      });

    if (!updatedUser) {
      throw new ORPCError("NOT_FOUND", { message: "ControlClaw can’t find your account. Sign in again." });
    }

    return updatedUser;
  });

export const profileRouter = {
  getProfile,
  updateProfile,
};
