"use client";

import ErrorPage from "@/components/ErrorPage";
import { useEffect } from "react";

function isAuthError(error: Error): boolean {
  // Check error name (preserved in some cases) or message patterns
  return (
    error.name === "AuthError" ||
    error.message === "Unauthorized" ||
    error.message === "Invalid session" ||
    error.message.includes("permission") ||
    error.message.includes("Unauthorized")
  );
}

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    // Log the error to an error reporting service
    console.error(error);
  }, [error]);

  // Handle authentication/authorization errors
  if (isAuthError(error)) {
    return (
      <ErrorPage
        icon="🔒"
        title="Access Denied"
        message="You don’t have permission to access this page. Please sign in with an authorized account."
        primaryAction={{
          label: "Sign In",
          onClick: () => (window.location.href = "/login"),
        }}
        secondaryAction={{
          label: "Go Home",
          onClick: () => (window.location.href = "/"),
        }}
      />
    );
  }

  return (
    <ErrorPage
      icon="⚠️"
      title="Something went wrong"
      message="An unexpected error occurred. Don’t worry, we’re working on it."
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
