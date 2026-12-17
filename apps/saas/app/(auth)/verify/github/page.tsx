"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState, Suspense } from "react";
import { Dialog, DialogPortal, DialogOverlay } from "@/components/ui/dialog";
import { toast } from "sonner";

function VerifyContent() {
  const searchParams = useSearchParams();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const code = searchParams.get("code");
    const installationId = searchParams.get("installation_id");

    const generateToken = async () => {
      try {
        const result = await fetch("/api/githubapp", {
          method: "POST",
          body: JSON.stringify({
            code,
            installationId,
          }),
        });
        const data = await result.json();
        if (result.status === 200 && data.success === true) {
          window.location.href = "/";
        }
      } catch (e) {
        console.log(e);
        window.location.href = "/";
        toast.error("Couldn’t verify your GitHub account. Try again.");
      }
      setLoading(false);
    };

    generateToken();
  }, [searchParams]);

  return (
    <Dialog open={loading}>
      <DialogPortal>
        <DialogOverlay className="flex items-center justify-center h-screen bg-background">
          <div className="text-center">
            {/* Circular spinner */}
            <div className="flex justify-center">
              <svg className="animate-spin h-20 w-20 text-primary" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path>
              </svg>
            </div>
            <p className="mt-4 text-lg text-muted-foreground">Redirecting…</p>
          </div>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  );
}

export default function Verify() {
  return (
    <Suspense
      fallback={
        <Dialog open={true}>
          <DialogPortal>
            <DialogOverlay className="flex items-center justify-center h-screen bg-background">
              <div className="text-center">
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
      }
    >
      <VerifyContent />
    </Suspense>
  );
}
