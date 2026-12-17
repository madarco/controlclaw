import { withSentryConfig } from "@sentry/nextjs/config";
import { createMDX } from "fumadocs-mdx/next";
import { withBotId } from "botid/next/config";
import type { NextConfig } from "next";
import path from "path";
import { writeSlots } from "./scripts/edition.mjs";
import { productRedirects } from "./lib/edition/product.redirects";
import { copyConnectorIcons } from "./scripts/public-connector-icons";

// The cloud build has the private folders and the open one does not (docs/plans/oss-fleet-seam.md):
// each slot in lib/edition points at whichever implementation this tree has. Committed in the right
// form already, so this only writes when a folder was removed or added back. The package scripts
// (`dev`, `build`, `vercel-build`, `start`) run `node scripts/edition.mjs` before Next loads this file,
// because the redirects slot imported above is resolved before this line runs. This call covers a
// plain `next dev`, for the next start.
writeSlots({ appDir: __dirname });

const withMDX = createMDX();

// The app logos are static files under public/connector-icons/<version>/, copied from console-ui.
copyConnectorIcons(__dirname);

/**
 * The tunnel `pnpm dev:ngrok` opens, as a bare host. Next dev refuses cross-origin requests for
 * its own assets, so a console browsed through that tunnel serves its HTML and then never
 * hydrates — every form sits there inert. Testing the agent's live browser needs exactly that
 * setup, because the box derives which origin may frame it from the callback URL. Empty in
 * production, where VM_CALLBACK_BASE_URL is unset and the console is its own origin anyway.
 */
function devTunnelOrigins(): string[] | undefined {
  const url = process.env.VM_CALLBACK_BASE_URL;
  if (!url) return undefined;
  try {
    return [new URL(url).host];
  } catch {
    return undefined;
  }
}

const nextConfig: NextConfig = {
  allowedDevOrigins: devTunnelOrigins(),

  /**
   * The console renamed two pages in the redesign — "Egress filtering" is now "Internet access"
   * and "Model providers" is "AI models". The old paths are in people's bookmarks and in links
   * we have already sent, so they keep working.
   *
   * The site's eight feature pages became sections of three (/product/firewall, /channels,
   * /fleet): each old URL goes to its section's anchor with a 308.
   *
   * /security/disclosure was removed: security problems go to GitHub issues now.
   */
  async redirects() {
    return [
      { source: "/dashboard/egress", destination: "/dashboard/internet", permanent: false },
      { source: "/settings/model-providers", destination: "/settings/ai-models", permanent: false },
      { source: "/security/disclosure", destination: "/security", permanent: true },
      ...productRedirects(),
    ];
  },

  /**
   * The app logos (`public/connector-icons/<CONNECTOR_VERSION>/<service>.webp`): the version is in
   * the path, so they are cached for a year. Next's default for a public file is `max-age=0`.
   */
  async headers() {
    return [
      {
        source: "/connector-icons/:version/:icon",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },

  async rewrites() {
    return [
      // Pricing from Framer
      {
        source: "/pricing",
        destination: "https://artsy-area-978003.framer.app/pricing",
      },
      {
        source: "/black-friday",
        destination: "https://artsy-area-978003.framer.app/black-friday",
      },
    ];
  },

  /* Used temporarly to design new components from Framer */
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "framerusercontent.com",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "*.public.blob.vercel-storage.com",
      },
    ],
  },

  typescript: {
    ignoreBuildErrors: true,
  },

  // The shared UI package ships TSX source (`packages/console-ui`), compiled here.
  transpilePackages: ["@controlclaw/console-ui"],

  experimental: {
    // The build cache grows ~0.1 GB per build; past Vercel's 3 GB limit it is dropped, and the cold
    // compile that follows peaks at ~10 GB RSS and runs out of memory on an 8 GB build machine.
    turbopackFileSystemCacheForBuild: false,
    /**
     * `radix-ui` and `@react-email/components` are barrels — `radix-ui` alone re-exports 55
     * packages — and `components/ui/button.tsx` imports from the first, so every page that renders
     * a button pulled all 55 into its module graph. Next already does this for `lucide-react`,
     * `date-fns`, `recharts` and `react-use` without being asked; these two are not on its list.
     *
     * Worth about 3% of the dev server's settled memory on a 60-page sweep, which is close to the
     * noise floor — it is here because it is the documented treatment for a barrel, not because it
     * is what fixed the 12 GB. See docs/dev-memory.md for what did.
     */
    optimizePackageImports: ["radix-ui", "@react-email/components"],
  },

  // For importing .md files directly:
  // Legacy webpack config, used during build:
  webpack: (config) => {
    config.module.rules.push({
      test: /\.md$/,
      use: "raw-loader",
    });
    return config;
  },
  turbopack: {
    root: path.join(__dirname, "../.."),
    rules: {
      "**/*.md": {
        loaders: ["raw-loader"],
        as: "*.js",
      },
    },
  },
  // For docker deployment:
  output: "standalone",
};

// BotID's challenge script and its proxy, under a fixed path (`docs/features/sign-up.md`). `proxy.ts`
// leaves that path alone, or a signed-out visitor's challenge would be redirected to /login.
export default withSentryConfig(withBotId(withMDX(nextConfig)), {
  // For all available options, see:
  // https://www.npmjs.com/package/@sentry/webpack-plugin#options

  // The cloud's Sentry organization and project (Vercel env). Used only to upload source maps, which
  // no build does today (no SENTRY_AUTH_TOKEN).
  org: process.env.SENTRY_ORG,

  project: process.env.SENTRY_PROJECT,

  // Only print logs for uploading source maps in CI
  silent: !process.env.CI,

  // For all available options, see:
  // https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/

  // Upload a larger set of source maps for prettier stack traces (increases build time)
  widenClientFileUpload: true,

  // No Sentry auth token is set at build time, so nothing is uploaded: do not generate browser
  // source maps for it. Remove this when a Sentry auth token is added to the build.
  sourcemaps: { disable: true },

  // Route browser requests to Sentry through a Next.js rewrite to circumvent ad-blockers.
  // This can increase your server load as well as your hosting bill.
  // Note: Check that the configured route will not match with your Next.js middleware, otherwise reporting of client-
  // side errors will fail.
  tunnelRoute: "/monitoring",

  // Tree-shake Sentry logger statements and enable Vercel Cron Monitors
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
    automaticVercelMonitors: true,
  },
});
