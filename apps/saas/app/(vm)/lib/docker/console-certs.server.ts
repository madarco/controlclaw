import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { RENEW_DAYS, notAfter } from "./console-ca";
import { ensureConsoleRelay } from "./console-private.server";
import { pagesCertFor } from "./local-pages.server";
import { WIDGET_SANDBOX_LABEL } from "./front-proxy";
import { withDockerBox } from "./docker-provision.server";
import { dockerConnect } from "./docker-hosts.server";
import { withTarget } from "./docker-target.server";

/**
 * The daily renewal of a console with nothing public's certificates (`docker-certs`): the relay's
 * (`ensureConsoleRelay` renews it within 90 days of its end and reloads the relay) and each box's
 * `.localhost` pages certificate, written into the box and Caddy reloaded. All from the same CAs, so
 * nothing changes on a box or in a browser. A box that does not answer is tried again the next day.
 */

/** Where the role keeps a box's pages certificate (its Caddyfile's `tls`). */
export const BOX_PAGES_CERT = "/etc/caddy/cc-pages.crt";
export const BOX_PAGES_KEY = "/etc/caddy/cc-pages.key";

export async function renewConsoleCerts(now = Date.now()): Promise<{ relays: number; pages: number; failed: number }> {
  const counts = { relays: 0, pages: 0, failed: 0 };
  const install = await installId();
  const rows = await db
    .select({ row: vm, host: dockerHost })
    .from(vm)
    .innerJoin(dockerHost, eq(dockerHost.id, vm.dockerHostId))
    .where(and(eq(vm.provider, "docker"), eq(dockerHost.kind, "local"), sql`${vm.status} not in ('creating', 'deleting')`));

  // The relay, through the first firewall that calls back privately (it is one relay per console).
  const fw = rows.find((r) => r.row.role === "mitm" && r.row.docker?.privateCallback && r.row.docker.subnets);
  if (fw) {
    try {
      await withTarget(() => dockerConnect.connect(fw.host), (t) =>
        ensureConsoleRelay(t, install, { name: fw.row.docker!.outsideNetwork, subnet: fw.row.docker!.subnets!.outside }),
      );
      counts.relays++;
    } catch (error) {
      counts.failed++;
      console.warn("[console-certs] could not bring the console relay up to date; tried again tomorrow", { error });
    }
  }

  for (const { row, host } of rows) {
    const ends = row.docker?.pagesCertNotAfter ? Date.parse(row.docker.pagesCertNotAfter) : NaN;
    if (!Number.isFinite(ends) || ends - now > RENEW_DAYS * 86_400_000) continue;
    try {
      const hostname = agentHostname(row);
      const names = row.role === "openclaw" ? [hostname, `${WIDGET_SANDBOX_LABEL}.${hostname}`] : [hostname];
      const cert = await pagesCertFor(host, names);
      if (!cert) continue;
      await withDockerBox(row, async (p, ref) => {
        const put = async (path: string, mode: string, body: string) => {
          const r = await p.exec(ref, ["install", "-o", "root", "-g", "caddy", "-m", mode, "/dev/stdin", path], body, 30_000);
          if (r.code !== 0) throw new Error(`could not write ${path}: ${r.stderr.slice(0, 200)}`);
        };
        await put(BOX_PAGES_KEY, "0640", cert.vars.cc_tls_key_pem);
        await put(BOX_PAGES_CERT, "0644", cert.vars.cc_tls_cert_pem);
        // A restart, not a reload: the firewall's Caddy has its admin API off, which a reload needs.
        const restart = await p.exec(ref, ["systemctl", "restart", "caddy"], undefined, 60_000);
        if (restart.code !== 0) throw new Error(`could not restart Caddy: ${restart.stderr.slice(0, 200)}`);
      });
      await db
        .update(vm)
        .set({ docker: sql`${vm.docker} || jsonb_build_object('pagesCertNotAfter', ${notAfter(cert.vars.cc_tls_cert_pem).toISOString()}::text)` })
        .where(eq(vm.id, row.id));
      counts.pages++;
    } catch (error) {
      counts.failed++;
      console.warn("[console-certs] could not renew a box's pages certificate; tried again tomorrow", { vmId: row.id, error });
    }
  }
  return counts;
}
