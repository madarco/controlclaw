"use client";
import { CONTAINER_NO_CODE, CONTAINER_SENT_VIA, containerCode, sentViaWithoutCode } from "@controlclaw/console-ui/lib/container-code";
import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useState } from "react";
import { KeyRound, Plus, ShieldCheck, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { CODE_LENGTH, extractCode } from "@/lib/confirm-code";
import { orpc } from "@/lib/orpc.client";
import {
  secretInput,
  type SecretInput,
  type SecretMetadata,
} from "../lib/secrets.schema";
import { LoginsSection, type LoginsDemo } from "./LoginsSection";
import { ListEmptyState } from "./ListEmptyState";
type Agent = { id: string; name: string | null };
type Demo = {
  secrets: SecretMetadata[];
  agents: Agent[];
  error?: string;
  logins?: LoginsDemo;
  /** Show the list as still loading (demo only). */
  loading?: boolean;
};
export function SecretsPage({ demo }: { demo?: Demo }) {
  const [secrets, setSecrets] = useState(
    demo?.secrets ?? ([] as SecretMetadata[]),
  );
  const [agents, setAgents] = useState(demo?.agents ?? ([] as Agent[]));
  const [loading, setLoading] = useState(!demo || !!demo.loading);
  const [error, setError] = useState(demo?.error ?? "");
  const [editing, setEditing] = useState<{
    mode: "create" | "update" | "replace";
    item?: SecretMetadata;
  } | null>(null);
  const [pending, setPending] = useState<{
    changeId: string;
    status: string;
    sentVia?: string | null;
  } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const refresh = useCallback(async () => {
    if (demo) return;
    setLoading(true);
    setError("");
    try {
      const [snapshot, available] = await Promise.all([
        orpc.secrets.list(),
        orpc.secrets.agents(),
      ]);
      setSecrets(snapshot.secrets);
      setAgents(available);
    } catch {
      setError(
        "Your firewall didn’t answer. Start or update it, then refresh.",
      );
    } finally {
      setLoading(false);
    }
  }, [demo]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  async function settle(changeId: string, originalId?: string) {
    for (let i = 0; i < 90; i++) {
      const result = await orpc.secrets.status({ changeId });
      if (["queued", "sent"].includes(result.status)) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (result.status === "awaiting_code") {
        // A container firewall on this console's Docker answered its code: confirm with it now.
        const auto = containerCode(result.sentVia);
        // A container firewall's change is never shown with its code. Once it was tried here and is
        // still waiting, it ends with an error rather than as a code form.
        if (auto && originalId) {
          setPending(null);
          throw new Error("Your firewall didn’t apply this change. Try again.");
        }
        if (auto) {
          setPending({ changeId, status: CONTAINER_SENT_VIA, sentVia: CONTAINER_SENT_VIA });
          // Its own failure clears the panel: the change waits on the firewall until it expires, and
          // a new change can be started at once.
          const confirmed = await orpc.secrets.confirm({ changeId, code: auto }).catch((error: unknown) => {
            setPending(null);
            throw new Error("Your firewall didn’t apply this change. Try again.", { cause: error });
          });
          return settle(confirmed.changeId, changeId);
        }
        setPending({
          changeId,
          status: result.status,
          sentVia: result.sentVia,
        });
        return;
      }
      if (result.status === "invalid" && originalId && result.attemptsLeft) {
        setPending({ changeId: originalId, status: "awaiting_code" });
        throw new Error(
          `Incorrect code. ${result.attemptsLeft} attempts left.`,
        );
      }
      setPending(null);
      if (!result.ok)
        throw new Error(
          result.message ??
            "This change expired or couldn’t be applied. Try again.",
        );
      if (result.snapshot) setSecrets(result.snapshot.secrets);
      setNotice(
        result.status === "cancelled"
          ? "Change cancelled."
          : "Saved on your firewall. Pending agent updates retry automatically.",
      );
      return;
    }
    setPending(null);
    throw new Error(
      "Your firewall didn’t finish this change. Refresh to see whether the change went through.",
    );
  }
  async function change(input: SecretInput) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (demo) {
        setEditing(null);
        setPending({
          changeId: "demo",
          status: "awaiting_code",
          sentVia: "Telegram",
        });
        return;
      }
      const result = await orpc.secrets.change(input);
      setEditing(null);
      setPending({ ...result, status: "queued" });
      await settle(result.changeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save this change.");
    } finally {
      setBusy(false);
    }
  }
  async function confirm(cancel = false) {
    if (!pending) return;
    setBusy(true);
    setError("");
    const entered = code;
    setCode("");
    try {
      if (demo) {
        setPending(null);
        setNotice(
          cancel ? "Change cancelled." : "Saved on your firewall.",
        );
        return;
      }
      const result = cancel
        ? await orpc.secrets.cancel({ changeId: pending.changeId })
        : await orpc.secrets.confirm({
            changeId: pending.changeId,
            code: entered,
          });
      await settle(result.changeId, pending.changeId);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn’t confirm this change.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <ConsolePage>
      <PageHead
        title="Secrets"
        sub="Give agents access to credentials without putting the values on their machines."
      />
      <div className="mb-6 flex items-start gap-3 rounded-xl border border-emerald-600/20 bg-emerald-500/5 p-5">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-emerald-600" />
        <div className="min-w-0 text-sm">
          <p className="font-medium">Values stay on your firewall</p>
          <p className="mt-1 text-muted-foreground">
            Agents receive a placeholder. Your firewall swaps it for the real
            value only at the destinations and locations you allow. Values
            can’t be viewed here.
          </p>
        </div>
      </div>
      {error && (
        <p
          role="alert"
          className="mb-4 rounded-lg border border-destructive/30 p-4 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-4 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {pending && (
        <div className="mb-6 rounded-xl border p-5">
          <p className="font-medium">
            {pending.status === "awaiting_code"
              ? "Confirm access to this secret"
              : pending.status === CONTAINER_SENT_VIA
                ? "No code needed"
                : "Waiting for your firewall"}
          </p>
          {pending.status === "awaiting_code" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void confirm();
              }}
              className="mt-3 flex flex-wrap items-end gap-3"
            >
              <div>
                <Label htmlFor="secret-code">
                  6-digit code{sentViaWithoutCode(pending.sentVia) ? ` via ${sentViaWithoutCode(pending.sentVia)}` : ""}
                </Label>
                <Input
                  id="secret-code"
                  className="mt-2 w-44 font-mono"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  value={code}
                  onChange={(e) => setCode(extractCode(e.target.value))}
                  required
                />
              </div>
              <Button type="submit" disabled={busy || code.length !== CODE_LENGTH}>
                Confirm change
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void confirm(true)}
              >
                Cancel change
              </Button>
              <p className="w-full text-sm text-muted-foreground">
                Check the hosts, locations and agents in the message before
                confirming. The code expires in 10 minutes.
              </p>
            </form>
          ) : pending.status === CONTAINER_SENT_VIA ? (
            <p className="mt-2 flex items-center gap-2 text-sm text-muted-foreground" data-testid="secrets-container">
              <Loader2 className="size-4 shrink-0 animate-spin" />
              {CONTAINER_NO_CODE}
            </p>
          ) : (
            <Loader2 className="mt-3 size-4 animate-spin" />
          )}
        </div>
      )}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">
          Your secrets{" "}
          <span className="ml-2 text-sm font-normal text-muted-foreground">
            {secrets.length}
          </span>
        </h2>
        <div className="flex gap-2">
          <Button
            variant="outline"
            aria-label="Refresh secrets"
            disabled={loading || busy}
            onClick={() => void refresh()}
          >
            <RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
          <Button
            disabled={busy || !!pending}
            onClick={() => setEditing({ mode: "create" })}
          >
            <Plus className="mr-2 size-4" />
            Add secret
          </Button>
        </div>
      </div>
      {!secrets.length ? (
        <ListEmptyState
          icon={KeyRound}
          title="No secrets yet"
          loading={loading}
        >
          Add an API token, choose where it can be used, and assign it to your
          agents.
        </ListEmptyState>
      ) : (
        <div className="space-y-3">
          {secrets.map((s) => (
            <article
              key={s.name}
              className="min-w-0 rounded-xl border bg-card p-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <h3 className="break-all font-mono text-sm font-semibold">
                    {s.name}
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {s.pendingVmIds.length
                      ? "Agent update pending"
                      : "Stored on your firewall"}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !!pending}
                    onClick={() => setEditing({ mode: "update", item: s })}
                  >
                    Edit access
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !!pending}
                    onClick={() => setEditing({ mode: "replace", item: s })}
                  >
                    Replace value
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy || !!pending}
                    onClick={() =>
                      void change({ action: "delete", name: s.name })
                    }
                  >
                    Delete
                  </Button>
                </div>
              </div>
              <dl className="mt-5 grid gap-4 text-sm sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">
                    Allowed hosts
                  </dt>
                  <dd className="break-all font-mono text-xs leading-6">
                    {s.rules.hosts.join(", ")}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">
                    Replacement locations
                  </dt>
                  <dd className="break-all text-xs leading-6">
                    {s.rules.locations
                      .map(
                        (l) =>
                          `${l.kind}: ${l.name}${l.kind === "header" && l.prefix ? ` (${JSON.stringify(l.prefix)})` : ""}`,
                      )
                      .join(", ")}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="mb-1 text-xs text-muted-foreground">
                    Assigned agents
                  </dt>
                  <dd className="break-words text-xs leading-6">
                    {s.vmIds
                      .map((id) => agents.find((a) => a.id === id)?.name ?? id)
                      .join(", ") || "Unassigned"}
                  </dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      )}
      <Dialog
        open={!!editing}
        onOpenChange={(open) => {
          if (!open && !busy) setEditing(null);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editing?.mode === "create"
                ? "Add secret"
                : editing?.mode === "replace"
                  ? "Replace value"
                  : "Edit access"}
            </DialogTitle>
            <DialogDescription>
              A new value or wider access needs a confirmation code. Removing
              access doesn’t.
            </DialogDescription>
          </DialogHeader>
          {editing && (
            <SecretForm
              key={`${editing.mode}-${editing.item?.name}`}
              mode={editing.mode}
              item={editing.item}
              agents={agents}
              busy={busy}
              submit={change}
            />
          )}
        </DialogContent>
      </Dialog>
      <LoginsSection demo={demo ? (demo.logins ?? { logins: [], agents: demo.agents }) : undefined} />
    </ConsolePage>
  );
}
function SecretForm({
  mode,
  item,
  agents,
  busy,
  submit,
}: {
  mode: "create" | "update" | "replace";
  item?: SecretMetadata;
  agents: Agent[];
  busy: boolean;
  submit: (input: SecretInput) => Promise<void>;
}) {
  const [name, setName] = useState(item?.name ?? ""),
    [value, setValue] = useState(""),
    [hosts, setHosts] = useState(item?.rules.hosts.join(", ") ?? ""),
    [error, setError] = useState("");
  const [locations, setLocations] = useState(
    item?.rules.locations ?? [
      { kind: "header" as const, name: "authorization", prefix: "Bearer " },
    ],
  );
  const [vmIds, setVmIds] = useState(item?.vmIds ?? ([] as string[]));
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        const parsed = secretInput.safeParse({
          action: mode,
          name,
          ...(mode !== "update" ? { value } : {}),
          rules: { hosts: hosts.split(/[\s,]+/).filter(Boolean), locations },
          vmIds,
        });
        if (!parsed.success) {
          setError(parsed.error.issues[0]?.message ?? "Check your input.");
          return;
        }
        setError("");
        setValue("");
        void submit(parsed.data);
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="secret-name">Environment variable name</Label>
        <Input
          id="secret-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={mode !== "create"}
          placeholder="GITHUB_TOKEN"
          required
          className="font-mono"
        />
      </div>
      {mode !== "update" && (
        <div className="space-y-2">
          <Label htmlFor="secret-value">
            {mode === "replace" ? "New value" : "Value"}
          </Label>
          <Input
            id="secret-value"
            type="password"
            autoComplete="new-password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            required
          />
          <p className="text-xs text-muted-foreground">
            Sent to your firewall. This field clears when you submit.
          </p>
        </div>
      )}
      {mode !== "replace" && (
        <>
          <div className="space-y-2">
            <Label htmlFor="secret-hosts">Allowed destination hosts</Label>
            <Input
              id="secret-hosts"
              placeholder="api.github.com, *.example.com"
              value={hosts}
              onChange={(e) => setHosts(e.target.value)}
              required
            />
            <p className="text-xs text-muted-foreground">
              Separate hosts with commas. *.example.com covers subdomains, not
              example.com itself. A lone * isn’t allowed.
            </p>
          </div>
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">
              Replacement locations
            </legend>
            {locations.map((loc, index) => (
              <div key={index} className="space-y-2 rounded-lg border p-3">
                <div className="flex gap-2">
                  <NativeSelect
                    aria-label={`Location ${index + 1} type`}
                    className="h-9 rounded-md border bg-background px-2 text-sm"
                    value={loc.kind}
                    onChange={(e) =>
                      setLocations(
                        locations.map((l, i) =>
                          i === index
                            ? e.target.value === "header"
                              ? {
                                  kind: "header",
                                  name: "authorization",
                                  prefix: "",
                                }
                              : { kind: "query", name: "api_key" }
                            : l,
                        ),
                      )
                    }
                  >
                    <option value="header">Header</option>
                    <option value="query">Query</option>
                  </NativeSelect>
                  <Input
                    aria-label={`Location ${index + 1} name`}
                    className="min-w-0"
                    value={loc.name}
                    required
                    onChange={(e) =>
                      setLocations(
                        locations.map((l, i) =>
                          i === index ? { ...l, name: e.target.value } : l,
                        ),
                      )
                    }
                  />
                </div>
                {loc.kind === "header" && (
                  <Input
                    aria-label={`Location ${index + 1} prefix`}
                    placeholder="Optional prefix, e.g. Bearer "
                    value={loc.prefix}
                    onChange={(e) =>
                      setLocations(
                        locations.map((l, i) =>
                          i === index ? { ...loc, prefix: e.target.value } : l,
                        ),
                      )
                    }
                  />
                )}
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  disabled={locations.length === 1}
                  onClick={() =>
                    setLocations(locations.filter((_, i) => i !== index))
                  }
                >
                  Remove location
                </Button>
              </div>
            ))}
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() =>
                setLocations([...locations, { kind: "query", name: "api_key" }])
              }
            >
              Add location
            </Button>
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Assigned agents</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={
                  !!agents.length && agents.every((a) => vmIds.includes(a.id))
                }
                onChange={(e) =>
                  setVmIds(e.target.checked ? agents.map((a) => a.id) : [])
                }
              />
              All current agents
            </label>
            {agents.map((a) => (
              <label
                key={a.id}
                className="flex items-start gap-2 break-all text-sm"
              >
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={vmIds.includes(a.id)}
                  onChange={(e) =>
                    setVmIds(
                      e.target.checked
                        ? [...vmIds, a.id]
                        : vmIds.filter((id) => id !== a.id),
                    )
                  }
                />
                {a.name ?? a.id}
              </label>
            ))}
            {!agents.length && (
              <p className="text-xs text-muted-foreground">
                No agents yet. You can assign this secret later.
              </p>
            )}
          </fieldset>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button className="w-full" type="submit" disabled={busy}>
        {busy ? "Sending…" : mode === "create" ? "Add secret" : "Save change"}
      </Button>
    </form>
  );
}
