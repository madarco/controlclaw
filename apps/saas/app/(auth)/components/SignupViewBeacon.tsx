"use client";

import { useEffect } from "react";
import { reportSignupView } from "@/lib/admin/ui";
import type { SignupView } from "../lib/signup-funnel.schema";

/** Reports one sign-up page view when mounted (docs/features/signup-funnel.md). Renders nothing. */
export function SignupViewBeacon({ view }: { view: SignupView }) {
  const key = JSON.stringify(view);
  useEffect(() => {
    reportSignupView(JSON.parse(key) as SignupView);
  }, [key]);
  return null;
}
