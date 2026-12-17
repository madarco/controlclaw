"use client";
"use client";

import * as Sentry from "@sentry/nextjs";
import Error from "next/error";
import { useEffect } from "react";

import GlobalErrorPage from "@/components/GlobalErrorPage";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <GlobalErrorPage
      icon="💥"
      title="Critical Error"
      message="Something went seriously wrong. Please try refreshing the page or contact support."
      primaryAction={{
        label: "Try Again",
        onClick: reset,
      }}
      secondaryAction={{
        label: "Go Home",
        onClick: () => (window.location.href = "/"),
      }}
    />
  );
}
