/**
 * Unit tests for a console with nothing public, as data (`console-private.ts`): when it is on (never
 * in the cloud), the relay's config and run arguments, and the release a box image must be from.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/docker/console-private"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserOrigin,
  consoleUpstream,
  privateAddHost,
  privateCallbackEnabled,
  privateFeatureProblem,
  parseFeatures,
  relayAddressOn,
  relayConfig,
  relayRunArgs,
} from "./console-private";

const CONTAINER = { SELF_HOSTED: "true", CC_CONSOLE_CONTAINER: "1", CC_CONSOLE_NETWORK: "controlclaw-console" };

test("on only for a self-hosted console in its container with no public address", () => {
  assert.equal(privateCallbackEnabled(CONTAINER), true);
  // The cloud is never self-hosted: whatever else is set, it is off.
  assert.equal(privateCallbackEnabled({ ...CONTAINER, SELF_HOSTED: undefined }), false);
  assert.equal(privateCallbackEnabled({ CC_CONSOLE_CONTAINER: "1", CC_CONSOLE_NETWORK: "x" }), false);
  assert.equal(privateCallbackEnabled({ ...CONTAINER, VERCEL_ENV: "production" }), false);
  // A public address wins: boxes call that.
  assert.equal(privateCallbackEnabled({ ...CONTAINER, VM_CALLBACK_BASE_URL: "https://c.example.com" }), false);
  assert.equal(privateCallbackEnabled({ ...CONTAINER, NEXT_PUBLIC_APP_URL: "https://c.example.com" }), false);
  // Not started by the CLI: no container, or no network to put the relay on.
  assert.equal(privateCallbackEnabled({ ...CONTAINER, CC_CONSOLE_CONTAINER: undefined }), false);
  assert.equal(privateCallbackEnabled({ ...CONTAINER, CC_CONSOLE_NETWORK: "" }), false);
});

test("the relay: the one name, the boxes' paths, the console by name, nothing published", () => {
  const cfg = relayConfig({ upstream: consoleUpstream({ PORT: "3000" }), certFingerprint: "AB:CD" });
  assert.match(cfg, /bind :443 ssl crt \/var\/lib\/haproxy\/relay\.pem alpn http\/1\.1/);
  assert.match(cfg, /deny deny_status 421 unless \{ req\.hdr\(host\),field\(1,:\) -i console\.controlclaw\.internal \}/);
  assert.match(cfg, /deny deny_status 403 unless \{ path_beg \/api\/vm-agent\/ \/api\/internal\/ready-pool\/ \} \|\| \{ path \/api\/mcp\/agent \}/);
  // Dot segments, encoded dots and slashes, backslashes and empty segments, refused before the
  // prefix is read: the console would resolve them to another route (checked against HAProxy 3.2).
  assert.match(cfg, /deny deny_status 400 if \{ path -m sub \/\. \} \|\| \{ path -m sub \/\/ \} \|\| \{ path -m sub \\\\ \} \|\| \{ path -i -m sub %2e \} \|\| \{ path -i -m sub %2f \} \|\| \{ path -i -m sub %5c \}/);
  // Next's server actions and router requests, other methods and body types (review of PR 909, finding 5).
  assert.match(cfg, /deny deny_status 405 unless METH_GET \|\| METH_POST/);
  assert.match(cfg, /deny deny_status 400 if \{ req\.hdr_cnt\(next-action\) gt 0 \}/);
  // How HAProxy reads these is checked by running them: console-relay.haproxy.test.ts.
  assert.match(cfg, /deny deny_status 400 if METH_POST !\{ req\.hdr_cnt\(content-type\) eq 1 \}/);
  assert.match(cfg, /deny deny_status 400 if METH_POST !\{ req\.fhdr\(content-type\),lower -m reg /);
  assert.doesNotMatch(cfg, /req\.hdr\(content-type\)/);
  assert.match(cfg, /server console console:3000 resolvers docker/);
  assert.match(cfg, /# certificate AB:CD/, "a renewed certificate is a new config, so it is reloaded");
  const args = relayRunArgs({ consoleNetwork: "controlclaw-console", volume: "v", image: "haproxy:x" });
  assert.ok(!args.includes("--publish") && !args.some((a) => a.startsWith("-p")));
  assert.deepEqual(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2), ["--cap-drop", "ALL"]);
  assert.ok(args.includes("net.ipv4.ip_unprivileged_port_start=443"));
  assert.equal(relayAddressOn("172.30.17.0/24"), "172.30.17.253");
  assert.equal(privateAddHost("172.30.17.253"), "console.controlclaw.internal:172.30.17.253");
  assert.equal(browserOrigin({ BETTER_AUTH_URL: "http://localhost:3000/x" }), "http://localhost:3000");
  assert.equal(browserOrigin({}), null);
});

test("a box image is used for a private callback only when its label says it can", () => {
  assert.deepEqual(parseFeatures("console-private"), ["console-private"]);
  assert.deepEqual(parseFeatures("<no value>"), []);
  assert.deepEqual(parseFeatures(""), []);
  const c = (o: Partial<Parameters<typeof privateFeatureProblem>[0]>) =>
    privateFeatureProblem({ image: "ghcr.io/madarco/controlclaw-box:1.57.0", labelled: [], builtOnHost: false, own: false, of: "agent", privateCallback: true, ...o });
  assert.equal(c({ image: "ghcr.io/madarco/controlclaw-box:1.60.0", labelled: ["console-private"] }), null);
  assert.match(c({})!, /cannot call this console back on its private name: it was built before that existed\..* --public-url or --quick-tunnel/);
  // Whatever its version says: the label decides.
  assert.match(c({ image: "ghcr.io/madarco/controlclaw-box:99.0.0", labelled: ["other"] })!, /built before/);
  // The base image, built on the host, runs the role from its repo at create: it says nothing.
  assert.equal(c({ image: "controlclaw-box-base:abc123", builtOnHost: true }), null);
  // An operator's own image: the label is what to add, not a console update.
  const own = c({ image: "me/box:dev", own: true })!;
  assert.match(own, /me\/box:dev \(DOCKER_BOX_IMAGE\) .* no label com\.controlclaw\.features=console-private\. Build it with scripts\/box-image\/build\.sh/);
  assert.doesNotMatch(own, /Update the console/);
  // A label that could not be read is said as such.
  assert.match(c({ labelled: null })!, /Could not read the labels of the box image/);
  // Only the .localhost pages need it (the console has a public address): no advice about one.
  const pages = c({ privateCallback: false })!;
  assert.match(pages, /cannot serve its pages at a \.localhost name/);
  assert.doesNotMatch(pages, /public address/);
  // The organization's firewall.
  assert.match(c({ of: "firewall" })!, /This organization's firewall was made from the box image .* Delete the organization's agents and its firewall/);
});
