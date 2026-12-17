import "server-only";
import { consoleCa } from "./console-private.server";
import { notAfter, signLeaf } from "./console-ca";

/**
 * The `.localhost` pages of boxes on This machine (Agents' pages: Only this machine): a certificate
 * per box from the console's pages CA, for its names, given to the role in the first-boot vars. The
 * role serves it instead of asking Let's Encrypt. Each box holds only its own key; the CA's key
 * never leaves the console's volume.
 */

/** The role's vars for a box's certificate, when its host serves `.localhost` pages; else null. */
export async function pagesCertFor(host: { kind: string; publicNames?: { mode: string } | null }, names: string[]): Promise<{ vars: Record<string, string>; notAfter: string } | null> {
  if (host.kind !== "local" || host.publicNames?.mode !== "local") return null;
  const ca = await consoleCa("pages");
  const leaf = await signLeaf("pages", ca, names);
  return {
    // The CA too: the box checks its own name's certificate before it reports ready, and a firewall
    // calls its agents by these names, whatever address boxes call the console at.
    vars: { cc_tls_cert_pem: leaf.certPem, cc_tls_key_pem: leaf.keyPem, cc_console_pages_ca_pem: ca.certPem },
    notAfter: notAfter(leaf.certPem).toISOString(),
  };
}
