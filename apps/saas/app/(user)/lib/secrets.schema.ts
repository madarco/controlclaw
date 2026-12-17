import { z } from "zod";
export {
  secretInput,
  secretSnapshot,
  secretSpec,
  type SecretInput,
  type SecretMetadata,
} from "@/lib/firewall/secrets-schema";
export const secretChangeId = z.object({
  changeId: z.string().min(1).max(100),
});
export const secretConfirm = secretChangeId.extend({
  code: z.string().regex(/^\d{6}$/),
});
