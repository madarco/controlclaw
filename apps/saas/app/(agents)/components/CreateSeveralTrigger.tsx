"use client";

import { Slot } from "@radix-ui/react-slot";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CreateSeveralAgents, type CreateSeveralApi } from "./CreateSeveralAgents";

/** Wraps a button and opens "Create several agents"; once confirmed it goes to the batch's page. */
export function CreateSeveralTrigger({ children, api }: { children: React.ReactNode; api?: CreateSeveralApi }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Slot onClick={() => setOpen(true)} data-testid="create-several-trigger">
        {children}
      </Slot>
      <CreateSeveralAgents open={open} onOpenChange={setOpen} api={api} onStarted={(batchId) => router.push(`/dashboard/agents/batches/${batchId}`)} />
    </>
  );
}
