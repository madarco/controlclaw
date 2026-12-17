import { publicProcedure } from "@/lib/orpc";
import { getChatwootUser } from "./chatwoot.server";

/**
 * Who the support chat should say the visitor is: their own id, name, email, organization and the
 * identity hash. Public because a signed-out visitor gets the chat too; they get `null`.
 */
const chatwootUser = publicProcedure.handler(async () => {
  try {
    return await getChatwootUser();
  } catch (error) {
    throw new Error("Could not read the support chat identity", { cause: error });
  }
});

export const supportRouter = { chatwootUser };
