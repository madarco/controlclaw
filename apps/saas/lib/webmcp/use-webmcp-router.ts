"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/** Reset stateful panels with refreshed server props after a tool mutation. */
export function useWebMcpRouter() {
  const router = useRouter();
  const [revision, setRevision] = useState(0);
  const [, startTransition] = useTransition();
  const toolRouter = useMemo(() => ({
    push: router.push,
    refresh() {
      startTransition(() => {
        router.refresh();
        setRevision((value) => value + 1);
      });
    },
  }), [router]);
  return { router: toolRouter, revision };
}
