"use client";

import { useEffect } from "react";
import { forgetInviteKey } from "@/app/(auth)/lib/invite-key-store";

/** An invitation that is no longer open: this tab forgets its key (`invite-key-store.ts`). */
export function ForgetInviteKey({ invitationId }: { invitationId: string }) {
  useEffect(() => forgetInviteKey(invitationId), [invitationId]);
  return null;
}
