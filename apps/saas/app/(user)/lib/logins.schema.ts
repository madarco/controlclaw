import { z } from "zod";
export {
  loginChange,
  loginSnapshot,
  loginId,
  type LoginChange,
  type LoginMetadata,
  type LoginSnapshot,
  type OnePasswordStatus,
} from "@/lib/firewall/logins-schema";
import { loginId } from "@/lib/firewall/logins-schema";

export const loginChangeId = z.object({ changeId: z.string().min(1).max(100) });
export const loginConfirm = loginChangeId.extend({ code: z.string().regex(/^\d{6}$/) });
/** Open the firewall's logins page: to add one, or to replace the password of `loginId`. */
export const loginOpen = z.object({ loginId: loginId.optional() });
