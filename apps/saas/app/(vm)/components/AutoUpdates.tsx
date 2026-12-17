"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Disclosure } from "@/app/(dashboard)/components/console-ui";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { AgentUpdateChangeView } from "@/app/(agents)/lib/agent-update.schema";
import type { UpdateWindow } from "@/lib/update-window";
import { autoUpdateActive, needsConfirmAgain } from "../lib/auto-update-view";

type Settings = Awaited<ReturnType<typeof orpc.autoUpdate.get>>;
const hour = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
export function updateScheduleLabel(s: UpdateWindow) {
  return `${hour(s.windowStartHour)}–${hour(s.windowStartHour + s.windowHours)} (${s.timezone})`;
}
/** The section's folded summary. */
export function autoUpdatesMeta(s: Settings): string {
  if (needsConfirmAgain(s)) return "Needs confirming";
  if (s.autoUpdate) return `Every night ${updateScheduleLabel(s)}`;
  return s.autoUpdateDefault ? "Turning on" : "Off";
}
function useSettings(live: boolean, initial?: Settings) {
  const [settings, setSettings] = useState<Settings | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setSettings(await orpc.autoUpdate.get());
      setError(null);
    } catch {
      setError("Couldn’t load automatic update settings.");
    }
  }, [live]);
  useEffect(() => {
    const initialRead = setTimeout(() => void refresh(), 0);
    if (!live) return () => clearTimeout(initialRead);
    const timer = setInterval(() => void refresh(), 15_000);
    return () => {
      clearTimeout(initialRead);
      clearInterval(timer);
    };
  }, [live, refresh]);
  return { settings, error, refresh };
}

/**
 * Automatic updates on the Firewall page: a folded section at the bottom, like Encrypted disk and
 * Advanced. The Overview's update line and the software line link to `#automatic-updates`, which
 * opens it.
 */
export function AutoUpdatesPanel({
  live = true,
  initial,
  defaultOpen = false,
}: {
  live?: boolean;
  initial?: Settings;
  defaultOpen?: boolean;
}) {
  const { settings, error, refresh } = useSettings(live, initial);
  return (
    <Disclosure
      id="automatic-updates"
      title="Automatic updates"
      meta={settings ? autoUpdatesMeta(settings) : null}
      defaultOpen={defaultOpen}
      data-testid="auto-updates-section"
    >
      {settings ? (
        <AutoUpdatesForm
          key={settings.organizationId}
          settings={settings}
          live={live}
          refresh={refresh}
        />
      ) : (
        <p className="text-sm text-ink-2" role={error ? "alert" : undefined}>
          {error ?? "Loading automatic updates…"}
        </p>
      )}
    </Disclosure>
  );
}
function AutoUpdatesForm({
  settings,
  live,
  refresh,
}: {
  settings: Settings;
  live: boolean;
  refresh: () => Promise<void>;
}) {
  const [window, setWindow] = useState<UpdateWindow>({
    windowStartHour: settings.windowStartHour,
    windowHours: settings.windowHours,
    timezone:
      settings.configured || typeof globalThis.window === "undefined"
        ? settings.timezone
        : Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const change = useFirewallChange<AgentUpdateChangeView>({
    live,
    initial: settings.pending,
    onSettled: refresh,
    rpc: {
      getChange: orpc.autoUpdate.getChange,
      confirm: orpc.autoUpdate.confirm,
      cancel: orpc.autoUpdate.cancel,
    },
    blank: (id) => ({
      id,
      vmId: "",
      summary: "Enable nightly automatic updates",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
  const pending =
    change.tracking?.status === "queued" ||
    change.tracking?.status === "awaiting_code";
  // On in the console, but the firewall holds no permission (a new firewall): the switch shows
  // what runs, which is nothing, and turning it on asks the firewall again.
  const confirmAgain = needsConfirmAgain(settings);
  const lastRun = settings.lastRun;
  const toggle = async (enabled: boolean) => {
    if (enabled) {
      await change.start(async () => {
        await orpc.autoUpdate.setWindow(window);
        return orpc.autoUpdate.enable();
      }, "Asking your firewall to turn them on…");
    } else {
      setBusy(true);
      setError(null);
      try {
        await orpc.autoUpdate.disable();
        await refresh();
      } catch {
        setError("Couldn’t turn automatic updates off. Try again.");
      } finally {
        setBusy(false);
      }
    }
  };
  const fieldClass =
    "h-9 w-full rounded-md border border-line bg-surface px-3 text-sm text-ink";
  return (
    <div className="space-y-5" data-testid="auto-updates-panel">
      <p className="m-0 max-w-[70ch] text-[13px] text-ink-2">
        Install updates on your firewall, agents and brain (your agents’ shared memory) inside a time window you choose.
      </p>
      <div className="flex items-center justify-between gap-4">
        <div>
          <label
            htmlFor="auto-update-enabled"
            className="font-medium text-ink"
          >
            Update every night
          </label>
          <p className="mt-1 text-[13px] text-ink-2">
            Confirm once with a code, or with none while nobody gets codes yet. Turn it off at any time.
          </p>
        </div>
        <Switch
          id="auto-update-enabled"
          checked={autoUpdateActive(settings)}
          disabled={
            !live ||
            busy ||
            !!pending ||
            change.state.busy ||
            (!settings.autoUpdate && !settings.supported)
          }
          onCheckedChange={(value) => void toggle(value)}
        />
      </div>
      {confirmAgain && !pending && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ink-2"
          role="alert"
          data-testid="auto-updates-confirm-again"
        >
          <span className="min-w-[12rem] flex-1">
            <b className="font-semibold text-ink">Your firewall needs to confirm automatic updates again.</b>{" "}
            It is a new firewall, or it lost your permission, so nightly updates don’t run.
            If someone gets confirmation codes, the firewall sends them one.
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              disabled={!live || busy || change.state.busy}
              onClick={() => void toggle(true)}
              data-testid="auto-updates-confirm-again-button"
            >
              Confirm again
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!live || busy || change.state.busy}
              onClick={() => void toggle(false)}
            >
              Turn off
            </Button>
          </span>
        </div>
      )}
      {settings.autoUpdateDefault && !settings.autoUpdate && !pending && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2"
          data-testid="auto-updates-default"
        >
          <span className="min-w-[12rem] flex-1">
            Automatic updates turn on by themselves. If your firewall asks for
            a code first, it sends one as soon as someone in your organization
            is approved on a chat channel.
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!live || busy}
            onClick={() => void toggle(false)}
            data-testid="auto-updates-keep-off"
          >
            Keep them off
          </Button>
        </div>
      )}
      {!settings.supported && (
        <p className="text-sm text-ink-2">
          Update your firewall first to enable automatic updates.
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          setSaved(false);
          try {
            await orpc.autoUpdate.setWindow(window);
            await refresh();
            setSaved(true);
          } catch {
            setError(
              "Couldn’t save the window. Check the time zone and try again.",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid gap-3 sm:grid-cols-[1fr_1fr_2fr]">
          <label className="space-y-1.5 text-[13px] text-ink-2">
            <span>Start time</span>
            <NativeSelect
              aria-label="Start time"
              className={fieldClass}
              value={window.windowStartHour}
              onChange={(e) => {
                setSaved(false);
                setWindow((w) => ({
                  ...w,
                  windowStartHour: Number(e.target.value),
                }));
              }}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <option key={h} value={h}>
                  {hour(h)}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="space-y-1.5 text-[13px] text-ink-2">
            <span>Window length</span>
            <NativeSelect
              aria-label="Window length"
              className={fieldClass}
              value={window.windowHours}
              onChange={(e) => {
                setSaved(false);
                setWindow((w) => ({
                  ...w,
                  windowHours: Number(e.target.value),
                }));
              }}
            >
              {Array.from({ length: 12 }, (_, i) => (
                <option key={i} value={i + 1}>
                  {i + 1} {i === 0 ? "hour" : "hours"}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label className="min-w-0 space-y-1.5 text-[13px] text-ink-2">
            <span>Time zone</span>
            <Input
              aria-label="Time zone"
              value={window.timezone}
              placeholder="Europe/Rome"
              onChange={(e) => {
                setSaved(false);
                setWindow((w) => ({ ...w, timezone: e.target.value }));
              }}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="outline" disabled={busy || !live}>
            Save window
          </Button>
          {saved && (
            <span role="status" className="text-sm text-ink-2">
              Window saved
            </span>
          )}
        </div>
      </form>
      <div className="text-[13px] leading-relaxed text-ink-2">
        <p className="m-0">How automatic updates run:</p>
        <ul className="m-0 mt-1 list-disc space-y-0.5 pl-5">
          <li>The firewall updates first, then your agents</li>
          <li>Updates can interrupt chats and restart boxes</li>
          <li>New runs and required reboots start only inside this window</li>
          <li>A ControlClaw release is installed only once it is at least 24 hours old</li>
          <li>OpenClaw stays on its pinned monthly version line</li>
        </ul>
      </div>
      <p className="text-[13px] text-ink-2" data-testid="auto-updates-last-run">
        Last automatic update:{" "}
        {settings.lastAutoRunAt
          ? new Date(settings.lastAutoRunAt).toLocaleString()
          : "Not run yet"}
        {lastRun?.status === "failed" ? (
          <span className="text-red-600 dark:text-red-400">
            . Failed: {lastRun.error}
          </span>
        ) : lastRun?.status === "cancelled" ? (
          ". Cancelled"
        ) : null}
        {settings.lastAutoBatchId ? (
          <Link className="ml-2 underline" href="/dashboard/activity">
            View activity
          </Link>
        ) : null}
      </p>
      {(error || change.state.error) && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error ?? change.state.error}
        </p>
      )}
      {change.state.note && (
        <p role="status" className="text-sm text-ink-2">
          {change.state.note}
        </p>
      )}
      <ConfirmCodeDialog
        change={
          change.tracking?.status === "awaiting_code" ? change.tracking : null
        }
        state={change.state}
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
        sender="Your firewall, through one of your agents,"
        warning="This code lets ControlClaw run software updates and required reboots every night until you turn automatic updates off."
      />
    </div>
  );
}
export function AutoUpdatesSoftwareLine({ live = true }: { live?: boolean }) {
  const { settings } = useSettings(live);
  if (!settings) return null;
  return (
    <p
      className="mb-4 text-[13px] text-ink-2"
      data-testid="auto-updates-software-line"
    >
      <Link
        className="underline underline-offset-4"
        href="/dashboard/firewall#automatic-updates"
      >
        {needsConfirmAgain(settings)
          ? "Your firewall needs to confirm automatic updates again →"
          : settings.autoUpdate
          ? `Updates automatically every night ${updateScheduleLabel(settings)}`
          : settings.autoUpdateDefault
            ? "Automatic updates are turning on →"
            : "Automatic updates are off →"}
      </Link>
    </p>
  );
}
