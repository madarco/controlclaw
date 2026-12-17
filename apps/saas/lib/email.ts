import { render } from "@react-email/components";
import { Resend } from "resend";
import { isSelfHosted } from "./runtime-env";

const CLOUD_FROM = "ControlClaw <noreply@controlclaw.com>";

type MailEnv = Record<string, string | undefined>;

/**
 * How this console sends email (docs/email.md, apps/saas/docs/features/self-hosted.md):
 *
 * - `simulated`: `SIMULATE_EMAIL=true`. Dev and test: every send is a log line.
 * - `smtp`: `SMTP_URL`, or `SMTP_HOST` (with `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`). A self-hoster's
 *   own mail server.
 * - `resend`: `RESEND_API_KEY`. The cloud.
 * - `none`: a self-hosted console with none of these. Nothing is sent; the links a person needs
 *   (invitation, sign-in link) are written to the console's log instead, and the pages say so.
 *
 * The cloud never reads the SMTP settings: with `SELF_HOSTED` unset the answer is `simulated` or
 * `resend`, exactly as before.
 */
export type EmailTransport = "simulated" | "smtp" | "resend" | "none";

export function emailTransport(env: MailEnv = process.env): EmailTransport {
  if (env.SIMULATE_EMAIL === "true") return "simulated";
  if (!isSelfHosted(env)) return "resend";
  const configured = configuredTransport(env);
  // Without a sender every send would fail: count it as no email, so the links go to the log and
  // the pages say so (`emailSettingsWarning` says why at start).
  if (configured === "none" || !mailFrom(env)) return "none";
  return configured;
}

function configuredTransport(env: MailEnv): "smtp" | "resend" | "none" {
  if (env.SMTP_URL?.trim() || env.SMTP_HOST?.trim()) return "smtp";
  if (env.RESEND_API_KEY?.trim()) return "resend";
  return "none";
}

/**
 * What is wrong with a self-hosted console's email settings, for the start log; null when nothing.
 * SMTP or Resend with no sender is the one case that would otherwise fail every send in silence.
 */
export function emailSettingsWarning(env: MailEnv = process.env): string | null {
  if (!isSelfHosted(env) || env.SIMULATE_EMAIL === "true") return null;
  const configured = configuredTransport(env);
  if (configured !== "none" && !mailFrom(env)) {
    return `[email] ${configured === "smtp" ? "SMTP" : "Resend"} is set but MAIL_FROM is not, so nothing is sent: links go to this log. Set MAIL_FROM to the address this console sends from.`;
  }
  return null;
}

/** True when `sendEmail` only logs (`SIMULATE_EMAIL=true`). */
export function emailIsSimulated(): boolean {
  return emailTransport() === "simulated";
}

/**
 * True when a sent email reaches nobody: simulated, or a self-hosted console with no mail settings.
 * The links a person needs then go to the log, and the UI says where to find them.
 */
export function emailGoesToLog(env: MailEnv = process.env): boolean {
  const transport = emailTransport(env);
  return transport === "simulated" || transport === "none";
}

/**
 * The sender. Ours in the cloud. A self-hosted console sends from `MAIL_FROM`, or from `SMTP_USER`
 * when that is an address. Never from ours: the owner's mail server or Resend account would refuse
 * it, or mark it as spoofed. Null when it has neither; `sendEmail` then refuses and says why.
 */
export function mailFrom(env: MailEnv = process.env): string | null {
  if (!isSelfHosted(env)) return CLOUD_FROM;
  const own = env.MAIL_FROM?.trim();
  if (own) return own;
  const user = env.SMTP_USER?.trim();
  if (!env.SMTP_URL?.trim() && user?.includes("@")) return user;
  return null;
}

type SmtpOptions = { host: string; port: number; secure: boolean; requireTLS: boolean; auth?: { user: string; pass: string } };

/**
 * The SMTP settings nodemailer takes. `SMTP_URL` (`smtp://user:pass@host:587`, `smtps://…` for TLS
 * from the start) wins; otherwise `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`.
 *
 * Port 465 (or `smtps://`) is TLS from the start. Any other port must upgrade with STARTTLS: a
 * server, or somebody in between, that does not offer it gets the send refused rather than the
 * password and the sign-in links in clear text. `SMTP_REQUIRE_TLS=false` lets a local catcher with
 * no TLS (mailpit on the same machine) through. `SMTP_SECURE=true` or `false` overrides the port's rule.
 */
export function smtpOptions(env: MailEnv = process.env): SmtpOptions {
  const url = env.SMTP_URL?.trim();
  let host: string;
  let port: number;
  let secure: boolean;
  let user: string | undefined;
  let pass: string;
  if (url) {
    const parsed = new URL(url);
    secure = parsed.protocol === "smtps:";
    host = parsed.hostname;
    port = Number(parsed.port || (secure ? 465 : 587));
    user = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    pass = decodeURIComponent(parsed.password);
  } else {
    host = env.SMTP_HOST?.trim() ?? "";
    port = Number(env.SMTP_PORT?.trim() || 587);
    secure = port === 465;
    user = env.SMTP_USER?.trim() || undefined;
    pass = env.SMTP_PASSWORD ?? "";
  }
  if (env.SMTP_SECURE) secure = env.SMTP_SECURE === "true";
  return {
    host,
    port,
    secure,
    requireTLS: !secure && env.SMTP_REQUIRE_TLS !== "false",
    ...(user ? { auth: { user, pass } } : {}),
  };
}

let resendClient: Resend | undefined;

function resend() {
  if (!resendClient) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error("RESEND_API_KEY is not set");
    resendClient = new Resend(apiKey);
  }
  return resendClient;
}

type SmtpTransporter = { sendMail(message: Record<string, unknown>): Promise<unknown> };
let smtpClient: SmtpTransporter | undefined;

async function smtp(): Promise<SmtpTransporter> {
  if (!smtpClient) {
    // Loaded only when a self-hosted console uses SMTP: the cloud never pulls it in.
    const nodemailer = await import("nodemailer");
    smtpClient = nodemailer.createTransport(smtpOptions()) as SmtpTransporter;
  }
  return smtpClient;
}

export async function sendEmail(to: string, subject: string, template: React.ReactElement, options?: { replyTo?: string }) {
  const transport = emailTransport();

  if (transport === "simulated") {
    console.log(`[email] simulated send to ${to}: ${subject}`);
    return;
  }
  if (transport === "none") {
    console.log(`[email] not sent (no SMTP_URL, SMTP_HOST or RESEND_API_KEY on this console) to ${to}: ${subject}`);
    return;
  }

  const from = mailFrom();
  if (!from) throw new Error("Failed to send email", { cause: new Error("Set MAIL_FROM to the address this console sends from") });
  const html = await render(template);

  // Both report the provider's own wording, which can carry addresses or server details: keep it
  // out of anything the caller might surface to a user.
  try {
    if (transport === "smtp") {
      await (await smtp()).sendMail({ from, to, subject, html, ...(options?.replyTo ? { replyTo: options.replyTo } : {}) });
      return;
    }
    const { error } = await resend().emails.send({ from, to, subject, html, ...(options?.replyTo ? { replyTo: options.replyTo } : {}) });
    if (error) throw new Error(`${error.name}: ${error.message}`);
  } catch (error) {
    throw new Error("Failed to send email", { cause: error });
  }
}
