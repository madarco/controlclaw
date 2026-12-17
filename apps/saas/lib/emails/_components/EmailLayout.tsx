import * as React from "react";
import { Body, Button, Container, Head, Hr, Html, Img, Link, Preview, Section, Text } from "@react-email/components";

/**
 * The frame every transactional email shares: logo, card, button, footer. Templates only supply
 * their words. Mail clients support neither oklch nor CSS variables, so the console's tokens
 * (packages/console-ui/src/styles/theme.css) are written out here as hex.
 */
export const emailColors = {
  page: "#f3f2ed", // --bg-2
  card: "#ffffff", // --surface
  line: "#e7e4dc", // --line
  ink: "#0d1117", // --ink
  ink2: "#3b4252", // --ink-2
  muted: "#6b7280", // --muted-foreground
  brand: "#345fcf", // --brand, oklch(0.52 0.18 265)
  brand2: "#5680e6", // --brand-2
  brandInk: "#0b288e", // --brand-ink
  brandSoft: "#e8f2ff", // --brand-soft
  brandBorder: "#b8cefd", // --brand-border
  error: "#a92227", // --block-fg
  warning: "#814900", // --ask-fg
} as const;

const fontFamily = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const monoFamily = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

/**
 * The logo is a PNG at twice its size, served from production: many clients drop SVG, and an email
 * outlives any preview deployment. `pnpm dev:email` sets EMAIL_ASSET_BASE_URL to `/static`, which
 * the preview serves from `lib/emails/static` (a link to `public/images/email`).
 */
const assetBase = process.env.EMAIL_ASSET_BASE_URL || "https://controlclaw.com/images/email";
const LOGO = { src: `${assetBase}/logo.png`, width: 148, height: 32 };

/* Narrow screens get less padding. Clients that drop <style> keep the desktop padding, which still fits. */
const responsiveCss = `
@media only screen and (max-width: 480px) {
  .cc-outer { padding: 24px 12px !important; }
  .cc-card { padding: 24px 20px !important; }
}
`;

export function EmailLayout({ preview, children, footer }: { preview: string; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <Html lang="en">
      <Head>
        {/* Light only: Apple Mail leaves it as designed. Gmail darkens it anyway; see docs/email.md. */}
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font -- an email's own head, not a Next.js page */}
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" />
        <style>{responsiveCss}</style>
      </Head>
      <Preview>{preview}</Preview>
      <Body style={{ margin: 0, padding: 0, backgroundColor: emailColors.page, fontFamily, color: emailColors.ink2, WebkitFontSmoothing: "antialiased" }}>
        <Container className="cc-outer" style={{ width: "100%", maxWidth: 560, margin: "0 auto", padding: "40px 16px" }}>
          <Section style={{ padding: "0 4px 20px" }}>
            <Link href="https://controlclaw.com">
              <Img src={LOGO.src} width={LOGO.width} height={LOGO.height} alt="ControlClaw" style={{ display: "block", border: 0 }} />
            </Link>
          </Section>
          <Section
            className="cc-card"
            style={{ backgroundColor: emailColors.card, border: `1px solid ${emailColors.line}`, borderRadius: 12, padding: "32px 32px 28px" }}
          >
            {children}
            {footer ? (
              <>
                <Hr style={{ borderColor: emailColors.line, borderTopWidth: 1, margin: "28px 0 20px" }} />
                {footer}
              </>
            ) : null}
          </Section>
          <Text style={{ margin: "20px 4px 0", fontSize: 12, lineHeight: "18px", color: emailColors.muted, fontFamily }}>
            ControlClaw is a service of Waldos LLC
          </Text>
        </Container>
      </Body>
    </Html>
  );
}

const textBase: React.CSSProperties = { fontFamily, margin: "0 0 16px" };

/** The email's title. */
export function EmailHeading({ children }: { children: React.ReactNode }) {
  return (
    <Text style={{ ...textBase, fontSize: 22, lineHeight: "30px", fontWeight: 600, letterSpacing: "-0.01em", color: emailColors.ink, margin: "0 0 12px" }}>
      {children}
    </Text>
  );
}

/** The organization's name above the title, on emails about one of several. */
export function EmailEyebrow({ children }: { children: React.ReactNode }) {
  return (
    <Text
      style={{ ...textBase, fontSize: 12, lineHeight: "18px", fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color: emailColors.muted, margin: "0 0 6px" }}
    >
      {children}
    </Text>
  );
}

/** A paragraph. `small` is for the secondary notes under the main one. */
export function EmailText({ children, small, style }: { children: React.ReactNode; small?: boolean; style?: React.CSSProperties }) {
  return (
    <Text
      style={{
        ...textBase,
        fontSize: small ? 14 : 15,
        lineHeight: small ? "22px" : "24px",
        color: small ? emailColors.muted : emailColors.ink2,
        ...style,
      }}
    >
      {children}
    </Text>
  );
}

/** The line in the footer that says why this person gets the email. */
export function EmailFooterNote({ children }: { children: React.ReactNode }) {
  return <Text style={{ ...textBase, margin: 0, fontSize: 13, lineHeight: "20px", color: emailColors.muted }}>{children}</Text>;
}

/** A name or value inside a sentence, set in the darker ink. */
export function EmailStrong({ children }: { children: React.ReactNode }) {
  return <span style={{ color: emailColors.ink, fontWeight: 500 }}>{children}</span>;
}

/** A fingerprint or other machine value. */
export function EmailCode({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ fontFamily: monoFamily, fontSize: 13, color: emailColors.ink, backgroundColor: emailColors.page, borderRadius: 4, padding: "1px 5px" }}>
      {children}
    </span>
  );
}

export function EmailLink({ href, children, muted }: { href: string; children: React.ReactNode; muted?: boolean }) {
  return (
    <Link href={href} style={{ color: muted ? emailColors.muted : emailColors.brand, textDecoration: "underline" }}>
      {children}
    </Link>
  );
}

/** The one action an email asks for. */
export function EmailButton({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Section style={{ margin: "24px 0 4px" }}>
      <Button
        href={href}
        style={{
          backgroundColor: emailColors.brand,
          color: "#ffffff",
          fontFamily,
          fontSize: 15,
          fontWeight: 500,
          lineHeight: "20px",
          borderRadius: 8,
          padding: "12px 20px",
          textDecoration: "none",
          display: "inline-block",
        }}
      >
        {children}
      </Button>
    </Section>
  );
}
