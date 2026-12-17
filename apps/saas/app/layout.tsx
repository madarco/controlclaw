import { WebMcpRuntime } from "@/lib/webmcp/WebMcpRuntime";
import type { Metadata } from "next";
import { inter, instrumentSerif, jetbrainsMono } from "@/lib/fonts";
import { ThemeProvider } from "@/components/theme-provider";
import { ConsoleUiProvider } from "@/components/ConsoleUiProvider";
import "./console.css";
import { Toaster } from "@/components/ui/sonner";
import { Loading } from "@/components/Loader";
import { VercelTelemetry } from "@/components/vercel-telemetry";
import Script from "next/script";
import { ConsentGate } from "@/components/consent-gate";
import { SITE_DESCRIPTION, SITE_NAME, SITE_URL } from "@/lib/site";
import { appIcons } from "@/lib/favicons";
import { getChatwootConfig } from "./(support)/lib/chatwoot.server";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  // Pages give their own name; " · ControlClaw" is added here. `title.absolute` skips it.
  title: { default: SITE_NAME, template: `%s · ${SITE_NAME}` },
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    locale: "en_US",
    url: `${SITE_URL}/`,
    title: SITE_NAME,
    description: SITE_DESCRIPTION,
  },
  twitter: { card: "summary_large_image", title: SITE_NAME, description: SITE_DESCRIPTION },
  // The filled shield in the cloud, the outlined one on a self-hosted console (lib/favicons.ts).
  icons: appIcons(),
};

const enableReactScan = false;
// Vercel sets VERCEL=1 at build and run time on every deployment, preview or production.
const onVercel = !!process.env.VERCEL;

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The support chat (Chatwoot), when it is configured.
  const chatwoot = getChatwootConfig();

  return (
    // The font variables go on <html>, not <body>: Tailwind's base style sets the page font on
    // <html> from `--font-sans`, which reads `--font-inter`. Declared on <body>, that variable
    // does not exist yet at <html>, and every page fell back to the system font.
    <html
      lang="en"
      className={`${inter.variable} ${instrumentSerif.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        {process.env.NEXT_PUBLIC_WEBMCP_OT_TOKEN ? <meta httpEquiv="origin-trial" content={process.env.NEXT_PUBLIC_WEBMCP_OT_TOKEN} /> : null}
        {/* Dev only, and react-scan has to load before React does, so it cannot be async. */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        {enableReactScan && process.env.NODE_ENV === "development" && <script src="https://unpkg.com/react-scan/dist/auto.global.js" />}
      </head>
      <Script src="https://js.stripe.com/v3/" />
      <body suppressHydrationWarning className="antialiased">
        <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
          <WebMcpRuntime />
          <ConsoleUiProvider>{children}</ConsoleUiProvider>
          {/* Their scripts are served by Vercel at /_vercel/*; anywhere else (the Dockerfile, CI's
              e2e build) they are a 404 on every page. */}
          {onVercel ? <VercelTelemetry /> : null}
          <Toaster />
          {/* Google Tag Manager, Google Analytics, the Google Ads tag and the support chat, none of which
              load until the visitor accepts. The gate is also the banner. Vercel's own analytics and
              Speed Insights stay above: they set no cookie and identify nobody. See
              docs/features/consent.md. */}
          <ConsentGate chatwoot={chatwoot} />
        </ThemeProvider>
      </body>
    </html>
  );
}
