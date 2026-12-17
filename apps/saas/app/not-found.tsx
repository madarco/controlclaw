"use client";

import ErrorPage from "@/components/ErrorPage";
import Link from "next/link";

export default function NotFound() {
  return (
    <ErrorPage
      icon="404"
      title="Page Not Found"
      message="The page you’re looking for doesn’t exist or has been moved."
      primaryAction={{
        label: "Go Home",
        onClick: () => (window.location.href = "/"),
      }}
      secondaryAction={{
        label: "Go Back",
        onClick: () => window.history.back(),
      }}
    />
  );
}
