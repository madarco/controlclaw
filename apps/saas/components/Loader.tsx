"use client";

import { Dialog, DialogPortal, DialogOverlay } from "@/components/ui/dialog";
import * as workbenchStore from "@/stores/workbench";
import { useStore } from "@nanostores/react";
import { memo } from "react";

export const Loading = memo(function Loading() {
  const isLoading = useStore(workbenchStore.isProjectLoading);
  return (
    <Dialog open={isLoading}>
      <DialogPortal>
        <DialogOverlay
          className="flex items-center justify-center h-screen backdrop-blur-2xl"
          style={{
            background: "radial-gradient(circle at center, rgba(255,255,255,0.95) 0%, rgba(255,255,255,0.8) 30%, rgba(255,255,255,0.4) 60%, transparent 100%)",
          }}
        >
          <div className="text-center">
            {/* Circular spinner */}
            <div className="flex justify-center">
              <svg className="animate-spin h-20 w-20 text-primary" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path>
              </svg>
            </div>
            <p className="mt-4 text-lg text-muted-foreground">Loading…</p>
          </div>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  );
});
