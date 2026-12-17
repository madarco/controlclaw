"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Activity, AlertTriangle, ArrowLeft, Bot, Check, ExternalLink, Globe, History, Info, Link2, Loader2, Sparkles, Stethoscope, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ActionMenu, type MenuItem } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import type { HostInfo } from "@/app/(mitm)/lib/net-lookup";
import type { FindingSession } from "@/app/(mitm)/lib/log-review-session";
import { FINDING_SEVERITY_TO_VERDICT } from "../lib/activity.schema";
import { ASK_DOCTOR_PARAM, findingHref } from "../lib/derive";
import { doctorActive, EVIDENCE_SHOWN, investigationRunning, surePercent } from "../lib/finding-view";
import type { FindingDetail } from "../lib/finding.schema";
import { FalseAlarmButton } from "./FalseAlarmButton";
import { VerdictPill } from "./ActivityLog";
import { FindingAsk, FindingHow, useFindingSession } from "./FindingSessionChat";
import { AskDoctorDialog, type AskDoctorDemo } from "./AskDoctorDialog";

function when(iso: string) {
  // UTC, deterministic across SSR and the client, like the Activity list.
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function RailCard({ title, Icon, note, children, testId }: { title: string; Icon: typeof Globe; note?: string; children: React.ReactNode; testId?: string }) {
  return (
    <section className="min-w-0 rounded-[14px] border border-line bg-surface px-3.5 py-3" data-testid={testId}>
      <h2 className="mb-2.5 flex items-center gap-2 text-[12.5px] font-semibold text-ink">
        <Icon className="h-3.5 w-3.5 text-ink-2" />
        {title}
        {note ? <span className="ml-auto text-[11.5px] font-normal text-ink-2">{note}</span> : null}
      </h2>
      <div className="text-[12.5px] text-ink-2">{children}</div>
    </section>
  );
}

function HostDetails({ h }: { h: HostInfo }) {
  const rows: [string, string | null | undefined][] = h.known?.own
    ? []
    : [
        ["Owner", h.owner],
        ["Network", [h.asn ? `AS${h.asn}` : null, h.asName ?? h.network].filter(Boolean).join(" ") || null],
        ["Range", h.range],
        ["Country", h.country],
        ["Reverse DNS", h.ptr],
        ["Addresses", h.kind === "name" ? h.addresses.join(", ") : null],
        ["Registered", h.kind === "name" ? [h.registered?.slice(0, 4), h.registrar].filter(Boolean).join(", ") || null : null],
      ];
  const shown = rows.filter(([, v]) => v);
  return (
    <div className="min-w-0" data-testid="finding-host">
      <div className="mb-2 break-all font-mono text-[13px] font-semibold text-ink">{h.host}</div>
      {shown.length ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {shown.map(([k, v]) => (
            <div key={k} className="contents">
              <dt>{k}</dt>
              <dd className="m-0 break-words text-ink">{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {h.known ? (
        <p className="mt-2 rounded-[8px] bg-bg-2 px-2.5 py-1.5 text-[12.5px] text-ink" data-testid="finding-host-known">
          <span className="font-medium">{h.known.service}.</span> {h.known.detail}
        </p>
      ) : null}
      {h.missing.length ? <p className="mt-2 text-[11.5px]">Not found: {h.missing.join("; ")}.</p> : null}
    </div>
  );
}

const DECISION_PILL: Record<string, string> = { allowed: "bg-allow-soft text-allow-fg", blocked: "bg-block-soft text-block-fg", asked: "bg-ask-soft text-ask-fg" };

/** The verdict: the summary large, the verdict pill, how sure, the evidence, and the model in a footer. */
function VerdictCard({ finding: f, running }: { finding: FindingDetail; running: boolean }) {
  const [more, setMore] = useState(false);
  const inv = f.investigation;
  const tone = running ? "run" : inv?.tone === "bad" ? "bad" : inv?.tone === "ok" ? "ok" : "muted";
  const edge = { run: "border-l-brand", bad: "border-l-block", ok: "border-l-allow", muted: "border-l-line-2" }[tone];
  const sure = surePercent(inv?.confidence);
  const evidence = inv?.evidence ?? [];
  const shown = more ? evidence : evidence.slice(0, EVIDENCE_SHOWN);
  const head = (
    <span className="mr-1 inline-flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.05em] text-ink-2">
      <Sparkles className="h-[13px] w-[13px]" />
      Investigation
    </span>
  );
  return (
    <section className={cn("rounded-[14px] border border-l-[3px] border-line bg-surface px-4 pb-3.5 pt-4 sm:px-5", edge)} data-testid="finding-investigation">
      {!inv ? (
        <>
          <div className="flex flex-wrap items-center gap-2">{head}</div>
          <p className="mt-3 text-[14px] text-ink-2">This finding is from before investigations.</p>
        </>
      ) : running ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {head}
            <span className="inline-flex h-[22px] items-center gap-1.5 rounded-[7px] bg-brand-soft px-2 text-[11.5px] font-semibold text-brand-ink">
              <Loader2 className="h-3 w-3 animate-spin" />
              Investigating
            </span>
          </div>
          <p className="mt-3 max-w-[70ch] text-[14.5px] leading-[1.5] text-ink">An AI agent in ControlClaw is checking this finding. It takes about a minute; its steps show below as it goes.</p>
          {f.explanation ? (
            <p className="mt-2.5 text-[13px] text-ink-2">
              <b className="font-semibold text-ink">The firewall&apos;s note:</b> {f.explanation}
            </p>
          ) : null}
        </>
      ) : inv.summary ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {head}
            <span className={cn("inline-flex h-[22px] items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-semibold", tone === "bad" ? "bg-block-soft text-block-fg" : tone === "ok" ? "bg-allow-soft text-allow-fg" : "bg-bg-2 text-ink-2")} data-testid="finding-check">
              {tone === "bad" ? <AlertTriangle className="h-3 w-3" /> : tone === "ok" ? <Check className="h-3 w-3" /> : null}
              {inv.label}
            </span>
            {sure != null ? (
              <span className="flex w-full items-center gap-2 text-[12px] text-ink-2 sm:ml-auto sm:w-auto" title={`${sure}% sure`} data-testid="finding-sure">
                <span className="relative h-[5px] w-16 overflow-hidden rounded-full bg-bg-2" aria-hidden>
                  <span className={cn("absolute inset-y-0 left-0 rounded-full", tone === "bad" ? "bg-block" : tone === "ok" ? "bg-allow" : "bg-ink-2")} style={{ width: `${sure}%` }} />
                </span>
                <b className="font-semibold tabular-nums text-ink">{sure}% sure</b>
              </span>
            ) : null}
          </div>
          <p className="mt-3 max-w-[70ch] text-[15.5px] font-medium leading-[1.5] tracking-[-0.008em] text-ink sm:text-[16.5px]">{inv.summary}</p>
          {inv.reason ? <p className="mt-1.5 text-[13px] text-ink-2">{inv.reason}</p> : null}
          {inv.status === "dismissed" ? (
            <p className="mt-1.5 text-[12.5px] text-ink-2">
              It is kept here, and you can still mark it as a false alarm or look at the traffic yourself.{" "}
              {inv.emailAnyway ? "It was still emailed, because of a refused request, a saved login's tripwire or a raw address." : "It was not emailed."}
            </p>
          ) : null}
          {evidence.length ? (
            <div className="mt-3.5">
              <div className="mb-1 text-[12px] font-semibold text-ink-2">Why</div>
              <ul className="m-0 list-none p-0">
                {shown.map((e, i) => (
                  <li key={i} className="relative break-words py-[3px] pl-4 text-[13px] leading-[1.5] text-ink-2 before:absolute before:left-[3px] before:top-[11px] before:h-[5px] before:w-[5px] before:rounded-full before:bg-line-2">
                    {e.text}
                  </li>
                ))}
              </ul>
              {evidence.length > EVIDENCE_SHOWN ? (
                <button type="button" onClick={() => setMore((m) => !m)} aria-expanded={more} className="ml-4 mt-1 text-[12.5px] font-medium text-brand-ink hover:underline" data-testid="finding-evidence-more">
                  {more ? "Show less" : `Show ${evidence.length - EVIDENCE_SHOWN} more`}
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="mt-3.5 flex flex-wrap justify-between gap-x-4 gap-y-1.5 border-t border-line pt-2.5 text-[11.5px] text-ink-2">
            <span>
              {[inv.model, inv.steps ? `${inv.steps} steps` : null, inv.inputTokens != null ? `${(inv.inputTokens + (inv.outputTokens ?? 0)).toLocaleString("en-US")} tokens` : null].filter(Boolean).join(" · ")}
            </span>
            <span className="inline-flex items-center gap-1.5" title="It reads public registries, your organization's logs and, with most AI providers, the web. It cannot block or change anything.">
              <Info className="h-3 w-3" />
              Advice only: it can&apos;t block or change anything
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {head}
            <span className="inline-flex h-[22px] items-center rounded-[7px] bg-bg-2 px-2 text-[11.5px] font-semibold text-ink-2" data-testid="finding-check">
              {inv.label}
            </span>
          </div>
          <p className="mt-3 text-[14px] text-ink-2">{inv.reason ?? "Not investigated."}</p>
        </>
      )}
    </section>
  );
}

function Requests({ f }: { f: FindingDetail }) {
  return (
    <section className="rounded-[14px] border border-line bg-surface" data-testid="finding-requests">
      <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-4 py-3 text-[13.5px] font-semibold text-ink sm:px-5">
        <Activity className="h-[15px] w-[15px] text-ink-2" />
        Requests around it
        <span className="ml-auto text-[12px] font-normal text-ink-2">This agent, 30 minutes either side</span>
      </h2>
      {f.requests.length ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="text-[11.5px] text-ink-2">
                <th className="px-4 py-2 font-medium sm:pl-5">Time</th>
                <th className="px-2.5 py-2 font-medium">Decision</th>
                <th className="px-2.5 py-2 font-medium">Request</th>
                <th className="px-2.5 py-2 font-medium">Status</th>
                <th className="px-4 py-2 text-right font-medium sm:pr-5">Sent</th>
              </tr>
            </thead>
            <tbody>
              {f.requests.map((q, i) => (
                <tr key={i} className={cn("border-t border-line", q.onFindingHost && "bg-ask-soft/60 shadow-[inset_3px_0_0_var(--color-ask)]")} data-testid={q.onFindingHost ? "finding-request-hit" : undefined}>
                  <td className="whitespace-nowrap px-4 py-1.5 font-mono text-[11.5px] text-ink-2 sm:pl-5">{q.at.slice(11, 19)}</td>
                  <td className="px-2.5 py-1.5">
                    <span className={cn("inline-flex h-[20px] items-center rounded-[6px] px-1.5 text-[11px] font-semibold", DECISION_PILL[q.decision] ?? "bg-bg-2 text-ink-2")}>{q.decision}</span>
                  </td>
                  <td className="break-all px-2.5 py-1.5 font-mono text-ink">
                    {q.method ? <span className="text-ink-2">{q.method} </span> : null}
                    {q.host}
                    {q.path ? <span className="text-ink-2">{q.path}</span> : null}
                  </td>
                  <td className={cn("px-2.5 py-1.5 tabular-nums", q.status != null && q.status >= 400 ? "font-semibold text-block-fg" : "text-ink-2")}>{q.status ?? "—"}</td>
                  <td className="whitespace-nowrap px-4 py-1.5 text-right tabular-nums text-ink-2 sm:pr-5">{q.bytesOut ? `${(q.bytesOut / 1024).toFixed(1)} KB` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="px-4 py-3 text-[13px] text-ink-2 sm:px-5">No other requests of this agent in the 30 minutes around it are still kept.</p>
      )}
    </section>
  );
}

function Rail({ f }: { f: FindingDetail }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 @[820px]:sticky @[820px]:top-3 max-@[820px]:grid max-@[820px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
      <RailCard title={f.hostDetails.length > 1 ? "Hosts" : "Host"} Icon={Globe} testId="finding-hosts">
        {f.hostDetails.length ? (
          <div className="flex flex-col gap-3">
            {f.hostDetails.map((h) => (
              <HostDetails key={h.host} h={h} />
            ))}
            <p className="text-[11.5px] leading-[1.45]">From DNS and the registries. The {f.hostDetails.length > 1 ? "hosts were" : "host was"} not contacted.</p>
          </div>
        ) : (
          <p>{f.hosts.length ? "The hosts have not been looked up yet." : "This finding names no single host."}</p>
        )}
      </RailCard>
      <RailCard title="Agents that reached it" Icon={Users} note="7 days" testId="finding-agents">
        {f.agentsOnHost.length ? (
          <ul className="flex flex-col gap-1.5">
            {f.agentsOnHost.map((a, i) => (
              <li key={i} className="flex items-center justify-between gap-3 text-[13px]">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
                  <Bot className="h-[13px] w-[13px] shrink-0 text-ink-2" />
                  <span className="truncate">{a.name ?? "A removed agent"}</span>
                  {a.isThisAgent ? <em className="shrink-0 text-[11.5px] not-italic text-ink-2">this one</em> : null}
                </span>
                <span className="whitespace-nowrap tabular-nums text-ink">
                  {a.requests}
                  {a.blocked ? <span className="text-ink-2">, {a.blocked} blocked</span> : null}
                </span>
              </li>
            ))}
            {f.agentsOnHost.length === 1 && f.agentsOnHost[0]?.isThisAgent ? <li className="mt-1 text-[11.5px]">No other agent.</li> : null}
          </ul>
        ) : (
          <p>No agent reached it in the last 7 days.</p>
        )}
      </RailCard>
      <RailCard title="Earlier findings" Icon={History} note="30 days" testId="finding-earlier">
        {f.earlierFindings.length ? (
          <ul className="-mx-2 flex flex-col">
            {f.earlierFindings.map((e) => (
              <li key={e.id} className="min-w-0">
                <Link href={findingHref(e.id)} className="block rounded-[8px] px-2 py-1.5 hover:bg-bg-2">
                  <span className="block text-[12.5px] font-medium text-ink">
                    {e.kind} <span className="break-all font-mono font-normal text-ink-2">{e.hosts.slice(0, 2).join(", ")}</span>
                  </span>
                  <span className="mt-px flex flex-wrap items-center gap-1.5 text-[11.5px]">
                    {e.at.slice(0, 10)}
                    {e.agent ? ` · ${e.agent}` : ""}
                    {e.check ? ` · ${e.check}` : ""}
                    {e.falseAlarm ? <span className="rounded-full bg-bg-2 px-1.5 py-px text-[10.5px] font-medium text-ink">False alarm</span> : null}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>None in the last 30 days for this host or agent.</p>
        )}
      </RailCard>
    </div>
  );
}

/** The finding page: what was flagged, what the investigation found and how, the follow-ups, the hosts and the traffic around it. */
export function FindingPage({
  finding: f,
  session: initial,
  canMarkFalseAlarms,
  live = true,
  dialog,
}: {
  finding: FindingDetail;
  session: FindingSession;
  canMarkFalseAlarms: boolean;
  /** Off on demo pages. */
  live?: boolean;
  /** Demo pages only: the Ask Doctor dialog open from the start, with this data. */
  dialog?: AskDoctorDemo & { question?: string };
}) {
  const router = useRouter();
  const onSettled = useCallback(() => router.refresh(), [router]);
  const { session, refresh } = useFindingSession(f.id, initial, live, onSettled);
  const running = investigationRunning(session) || (f.investigation?.status === "pending" || f.investigation?.status === "running");
  const oneHost = f.hosts.length === 1 && f.category && f.category !== "normal";
  const [ask, setAskState] = useState<string | null>(dialog ? (dialog.question ?? "") : null);
  // Each opening mounts the dialog afresh, so it starts from the question it was opened with.
  const [opened, setOpened] = useState(0);
  const setAsk = (q: string | null) => {
    if (q !== null) setOpened((n) => n + 1);
    setAskState(q);
  };
  const doctorOn = doctorActive(session);
  // A session from this finding still waiting for its code: the dialog picks it up at the code step.
  const waiting = session.doctor?.state === "proposed" ? session.doctor.sessionId : undefined;
  const canDoctor = !!f.agent && !session.doctorBlocked;

  // `?ask=doctor` (old Doctor-tab links, and links from elsewhere) opens the dialog once.
  useEffect(() => {
    if (!live) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get(ASK_DOCTOR_PARAM) !== "doctor") return;
    url.searchParams.delete(ASK_DOCTOR_PARAM);
    window.history.replaceState(null, "", url);
    if (canDoctor && !doctorOn) {
      setOpened((n) => n + 1);
      setAskState("");
    }
  }, [live, canDoctor, doctorOn]);

  const openDoctor = () => {
    if (waiting) return setAsk("");
    if (!session.doctor || !live) return;
    void openInNewTab(() => orpc.doctor.chat({ sessionId: session.doctor!.sessionId }), "Couldn’t open Doctor’s chat on your firewall.");
  };

  const menu: MenuItem[] = [
    ...(f.agent && f.runId
      ? [
          {
            label: "See the firewall's review",
            sub: "What its model was sent and answered. Opens on your firewall.",
            icon: ExternalLink,
            onClick: () => void openInNewTab(() => orpc.egress.openAiReviewHistory({ vmId: f.agent!.id, runId: f.runId! }), "Couldn’t open the review. Try again."),
            "data-testid": "finding-see-review",
          },
        ]
      : []),
    {
      label: "Copy link",
      icon: Link2,
      onClick: () =>
        void navigator.clipboard.writeText(new URL(findingHref(f.id), window.location.origin).toString()).then(
          () => toast.success("Link copied"),
          () => toast.error("Couldn’t copy the link."),
        ),
      "data-testid": "finding-copy-link",
    },
  ];

  return (
    <div className="@container flex flex-col" data-testid="finding-page">
      <Link href="/dashboard/activity?tab=findings" className="mb-3 inline-flex w-fit items-center gap-1.5 text-[12.5px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Findings
      </Link>
      <div className="mb-[18px] flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-1.5 capitalize">
            <VerdictPill verdict={FINDING_SEVERITY_TO_VERDICT[f.severity] ?? null} label={f.severity} finding />
            {f.falseAlarmId ? <span className="rounded-full bg-bg-2 px-[7px] py-0.5 text-[11px] font-medium normal-case text-ink-2">False alarm</span> : null}
          </div>
          <h1 className="m-0 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 break-words text-[22px] font-semibold leading-[1.2] tracking-[-0.015em] text-ink">
            {f.kind}
            {f.hosts.length ? <span className="break-all font-mono text-[17px] font-medium text-ink-2">{f.hosts.join(", ")}</span> : null}
          </h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[13px] text-ink-2">
            <Bot className="h-[13px] w-[13px]" />
            {f.agent ? (
              <Link href={`/dashboard/agents/${encodeURIComponent(f.agent.id)}`} className="font-medium text-ink hover:underline">
                {f.agent.name ?? "An agent"}
              </Link>
            ) : (
              "An agent"
            )}
            <span aria-hidden>·</span>
            {when(f.occurredAt)}
            <span aria-hidden>·</span>
            {f.pass === "scan" ? "flagged by the firewall's scan" : "flagged by the firewall's review every minute"}
          </p>
          {f.explanation && !running ? <p className="mt-2 max-w-[80ch] text-[13px] text-ink-2">{f.explanation}</p> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:pt-6">
          {oneHost ? (
            <FalseAlarmButton
              falseAlarm={{ host: f.hosts[0]!, category: f.category!, vmId: f.agent?.id ?? null, markedId: f.falseAlarmId }}
              agent={f.agent?.name ?? null}
              canManage={canMarkFalseAlarms}
              onChanged={() => router.refresh()}
            />
          ) : null}
          {f.agent ? (
            waiting ? (
              <Button size="sm" onClick={openDoctor} data-testid="finding-enter-code">
                <Stethoscope className="h-3.5 w-3.5" />
                Enter the code
              </Button>
            ) : doctorOn ? (
              <Button size="sm" onClick={openDoctor} data-testid="finding-open-doctor">
                <span className="h-2 w-2 rounded-full bg-primary-foreground shadow-[0_0_0_3px_rgba(255,255,255,0.3)]" aria-hidden />
                Open Doctor
                <ExternalLink className="h-3.5 w-3.5" />
              </Button>
            ) : (
              <Button size="sm" disabled={!canDoctor} title={session.doctorBlocked ?? undefined} onClick={() => setAsk("")} data-testid="finding-ask-doctor">
                <Stethoscope className="h-3.5 w-3.5" />
                Ask Doctor
              </Button>
            )
          ) : null}
          <ActionMenu items={menu} ariaLabel="More about this finding" data-testid="finding-menu" />
        </div>
      </div>

      {doctorOn && session.doctor ? (
        <div className="mb-4 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-[12px] border border-allow-border bg-allow-soft px-3.5 py-2.5 text-[13px] text-ink" data-testid="finding-doctor-banner">
          <span className="h-2 w-2 shrink-0 rounded-full bg-allow" aria-hidden />
          <span className="min-w-0 flex-1">
            {session.doctor.state === "proposed" ? (
              <>
                <b className="font-semibold">Doctor is waiting for your code</b> on {f.agent?.name ?? "the agent"}.
              </>
            ) : (
              <>
                <b className="font-semibold">Doctor is working on this finding</b> on {f.agent?.name ?? "the agent"} since {session.doctor.at.slice(11, 16)} UTC. Its chat is on your firewall.
              </>
            )}
          </span>
          <button type="button" className="font-medium text-brand-ink hover:underline" onClick={openDoctor}>
            {waiting ? "Enter the code" : "Open the chat"}
          </button>
          {waiting && live ? (
            <button
              type="button"
              className="font-medium text-ink-2 hover:text-ink hover:underline"
              onClick={() => void orpc.doctor.stop({ sessionId: waiting }).then(refresh, () => toast.error("Couldn’t cancel it. Try again."))}
              data-testid="finding-doctor-cancel"
            >
              Cancel it
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-[18px] @[820px]:grid-cols-[minmax(0,1fr)_300px]">
        <div className="flex min-w-0 flex-col gap-3.5">
          <VerdictCard finding={f} running={running} />
          {f.investigation && f.investigation.status !== "not_investigated" ? <FindingHow session={session} /> : null}
          {!running && (f.agent || session.turns.length) ? (
            <FindingAsk findingId={f.id} agent={f.agent} hosts={f.hosts} session={session} live={live} onAsked={refresh} onDoctor={(q) => setAsk(q)} onOpenDoctor={openDoctor} />
          ) : null}
          <Requests f={f} />
        </div>
        <Rail f={f} />
      </div>

      {f.agent ? (
        <AskDoctorDialog
          key={opened}
          open={ask !== null}
          onOpenChange={(o) => !o && setAsk(null)}
          findingId={f.id}
          agent={f.agent}
          question={ask ?? ""}
          takesQuestion={session.doctorQuestion}
          resume={waiting}
          live={live}
          demo={dialog}
        />
      ) : null}
    </div>
  );
}
