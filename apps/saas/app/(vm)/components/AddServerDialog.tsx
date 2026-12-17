"use client";

import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { AlertTriangle, ArrowLeft, Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { addSshHostSchema } from "../lib/docker/docker-hosts.schema";
import type { DockerHostView } from "../lib/docker/docker-hosts.types";
import { CmdBlock } from "./PrivateCloudParts";

/** The key a server shows now, as `dockerHosts.scanKey` reads it. */
export type ScannedKey = { type: string; fingerprint: string; command: string; trusted: "same" | "changed" | "none" };

function message(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

/**
 * Add a server, in two steps (docs/features/private-cloud.md, A server over SSH): 1. the name,
 * address, port and user; Next makes the console's key for it and shows the lines to run there.
 * 2. the key the server shows, to compare with the one it prints, then trust it.
 *
 * Also opened for a server already on the list: one whose key is not trusted yet (at step 1, with its
 * lines), and one whose key is compared again (at step 2). `demo` shows a state and calls nothing.
 */
export function AddServerDialog({
  open,
  onOpenChange,
  host: initialHost,
  startStep = 1,
  onAdded,
  onTrusted,
  demo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A server on the list already; left out, a new one. */
  host?: DockerHostView | null;
  startStep?: 1 | 2;
  /** The server was added (step 1). */
  onAdded?: (h: DockerHostView) => void;
  /** Its key is trusted: the dialog closes and the page checks the server. */
  onTrusted: (h: DockerHostView) => void;
  demo?: { scan?: ScannedKey };
}) {
  const [host, setHost] = useState<DockerHostView | null>(initialHost ?? null);
  const [step, setStep] = useState<1 | 2>(startStep);
  const [scan, setScan] = useState<ScannedKey | null>(demo?.scan ?? null);
  const [busy, setBusy] = useState<"" | "scan" | "trust">("");
  const [error, setError] = useState("");
  /** Bumped by Try again: reads the key again after a failed read. */
  const [attempt, setAttempt] = useState(0);
  const form = useForm<z.input<typeof addSshHostSchema>, unknown, z.output<typeof addSshHostSchema>>({
    resolver: zodResolver(addSshHostSchema),
    defaultValues: {
      name: initialHost?.name ?? "",
      address: initialHost?.address ?? "",
      port: initialHost?.port ?? 22,
      user: initialHost?.user ?? "controlclaw",
    },
  });

  // Each opening starts where the caller says, with what the server has now.
  useEffect(() => {
    if (!open) return;
    setHost(initialHost ?? null);
    setStep(startStep);
    setScan(demo?.scan ?? null);
    setError("");
    form.reset({ name: initialHost?.name ?? "", address: initialHost?.address ?? "", port: initialHost?.port ?? 22, user: initialHost?.user ?? "controlclaw" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Step 2 reads the key the server shows now.
  useEffect(() => {
    if (!open || step !== 2 || !host || demo || scan) return;
    let live = true;
    setBusy("scan");
    setError("");
    orpc.dockerHosts
      .scanKey({ id: host.id })
      .then((s) => live && setScan(s))
      .catch((e) => live && setError(message(e, "Could not read the server's key.")))
      .finally(() => live && setBusy(""));
    return () => {
      live = false;
    };
  }, [open, step, host, demo, scan, attempt]);

  async function add(values: z.output<typeof addSshHostSchema>) {
    if (demo) return;
    setError("");
    try {
      const h = await orpc.dockerHosts.addSsh({ name: values.name, address: values.address, port: values.port, user: values.user });
      setHost(h);
      onAdded?.(h);
    } catch (e) {
      setError(message(e, "Could not add the server."));
    }
  }

  async function trust() {
    if (demo || !host || !scan) return;
    setBusy("trust");
    setError("");
    try {
      const h = await orpc.dockerHosts.trustKey({ id: host.id, fingerprint: scan.fingerprint });
      onTrusted(h);
      onOpenChange(false);
    } catch (e) {
      setError(message(e, "Could not trust this key."));
    } finally {
      setBusy("");
    }
  }

  const added = !!host;
  const wasTrusted = !!initialHost?.hostKey;
  const adding = form.formState.isSubmitting;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[600px]" data-testid="add-server">
        <DialogHeader>
          <DialogTitle>{initialHost ? initialHost.name : "Add a server"}</DialogTitle>
          <DialogDescription>The console creates agents on it over SSH.</DialogDescription>
        </DialogHeader>

        {!wasTrusted && (
          <ol className="flex gap-3 text-[13px] text-muted-foreground sm:gap-[18px]" aria-label="Steps">
            <StepMark n={1} state={step === 1 ? "on" : "done"}>
              Set up the server
            </StepMark>
            <StepMark n={2} state={step === 2 ? "on" : "todo"}>
              Trust its key
            </StepMark>
          </ol>
        )}

        {step === 1 ? (
          <Form {...form}>
            <form id="add-server-form" className="grid min-w-0 gap-2.5" onSubmit={form.handleSubmit(add)}>
              <div className="grid gap-x-3.5 gap-y-3 sm:grid-cols-2">
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem className="min-w-0">
                      <FormLabel>Name</FormLabel>
                      <FormControl>
                        <Input placeholder="Office server" maxLength={60} disabled={added} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="address"
                  render={({ field }) => (
                    <FormItem className="min-w-0">
                      <FormLabel>Address</FormLabel>
                      <FormControl>
                        <Input placeholder="agents.example.com" disabled={added} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="port"
                  render={({ field }) => (
                    <FormItem className="min-w-0">
                      <FormLabel>SSH port</FormLabel>
                      <FormControl>
                        <Input
                          inputMode="numeric"
                          name={field.name}
                          ref={field.ref}
                          onBlur={field.onBlur}
                          disabled={added}
                          value={String(field.value ?? "")}
                          onChange={(e) => field.onChange(e.target.value.replace(/\D/g, ""))}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name="user"
                  render={({ field }) => (
                    <FormItem className="min-w-0">
                      <FormLabel>User on the server</FormLabel>
                      <FormControl>
                        <Input className="font-mono" disabled={added} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              {host && host.setup.length > 0 ? (
                <>
                  <p className="text-[13px] text-muted-foreground">A user only for the console, not root. The lines below create it.</p>
                  <p className="mt-2.5 text-[13px] font-semibold text-ink">Run this on the server as root</p>
                  <CmdBlock lines={host.setup} label="The lines to run on the server" />
                  <p className="text-[13px] text-muted-foreground">The console&apos;s key can only talk to Docker: no shell, no files, no port forwarding.</p>
                </>
              ) : (
                <p className="text-[13px] text-muted-foreground">A user only for the console, not root. Next shows the lines that create it.</p>
              )}
            </form>
          </Form>
        ) : (
          <div className="grid min-w-0 gap-2.5" data-testid="add-server-key">
            {busy === "scan" ? (
              <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> Reading the server&apos;s key…
              </p>
            ) : !scan && error ? (
              <Button
                variant="outline"
                size="sm"
                className="justify-self-start"
                onClick={() => {
                  setError("");
                  setAttempt((n) => n + 1);
                }}
                data-testid="add-server-scan-again"
              >
                Try again
              </Button>
            ) : scan ? (
              <>
                {scan.trusted === "changed" && (
                  <p className="flex items-start gap-2 text-[13.5px] font-medium text-block-fg" role="alert">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <span>This is not the key you trusted. Nothing runs on this server until you trust a key again.</span>
                  </p>
                )}
                <p className="text-[13.5px] text-ink-2">
                  Check that the console is talking to your server. Run this on {host?.name ?? "the server"} and compare the result with the key below.
                </p>
                <CmdBlock lines={[scan.command]} label="The command that prints the server's key" />
                <div className="grid gap-1.5 rounded-[10px] border p-3">
                  <span className="text-[13px] font-medium text-ink">The key the console sees</span>
                  <code className="font-mono text-[13px] break-all text-ink">{scan.fingerprint}</code>
                </div>
                {scan.trusted === "same" ? (
                  <p className="text-[13px] text-muted-foreground">This is the key you trusted.</p>
                ) : (
                  <p className="text-[13px] text-muted-foreground">If they don&apos;t match, stop here and check the address.</p>
                )}
              </>
            ) : null}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter className="flex-wrap gap-2">
          {step === 1 ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              {added ? (
                <Button variant="brand" onClick={() => setStep(2)} data-testid="add-server-next">
                  Next
                </Button>
              ) : (
                <Button variant="brand" type="submit" form="add-server-form" disabled={adding} data-testid="add-server-next">
                  {adding && <Loader2 className="size-4 animate-spin" />} Next
                </Button>
              )}
            </>
          ) : (
            <>
              {!wasTrusted && (
                <Button variant="outline" className="sm:mr-auto" onClick={() => setStep(1)}>
                  <ArrowLeft className="size-4" /> Back
                </Button>
              )}
              {scan?.trusted === "same" ? (
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
              ) : (
                <Button variant="brand" disabled={!scan || !!busy} onClick={() => void trust()} data-testid="add-server-trust">
                  {busy === "trust" ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />} They match, trust this key
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StepMark({ n, state, children }: { n: number; state: "on" | "done" | "todo"; children: React.ReactNode }) {
  return (
    <li className={cn("flex items-center gap-[7px]", state === "on" && "font-medium text-ink")}>
      <span
        className={cn(
          "grid size-5 place-items-center rounded-full border text-[11.5px] font-semibold",
          state === "on" && "border-brand bg-brand text-white",
          state === "done" && "border-allow-border bg-allow-soft text-allow-fg",
        )}
      >
        {state === "done" ? <Check className="size-3" /> : n}
      </span>
      {children}
    </li>
  );
}
