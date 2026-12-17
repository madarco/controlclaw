import assert from "node:assert/strict";
import { test } from "node:test";
import { browserLink, consoleBrowserBase, consoleTailnetOrigin, ownPageRedirect, setConsoleTailnetOrigin } from "@/lib/console-browser";
import { TAILNET_TAGS } from "@/app/(vm)/lib/docker/console-tailnet";
import { connectRemoteAccessSchema, tailnetPolicy } from "./remote-access.schema";
import { TailnetApiError, checkDevicesScope, deleteTailnetDevice, mintTailnetKey } from "./tailnet-api.server";
import { remoteAccessUnavailable, statusToRow } from "./remote-access.server";

const TS = "https://controlclaw.tail1234.ts.net";

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const before = { ...process.env };
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  try {
    run();
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
    Object.assign(process.env, before);
    setConsoleTailnetOrigin(null);
  }
}

test("the cloud: no tailnet address, links and redirects as they always were", () => {
  withEnv({ SELF_HOSTED: undefined, VERCEL_ENV: "production" }, () => {
    setConsoleTailnetOrigin(TS);
    assert.equal(consoleTailnetOrigin(), null);
    assert.equal(consoleBrowserBase("https://controlclaw.com/"), "https://controlclaw.com");
    assert.equal(browserLink("https://controlclaw.com/api/auth/magic-link/verify?token=t", "https://controlclaw.com"), "https://controlclaw.com/api/auth/magic-link/verify?token=t");
    assert.equal(ownPageRedirect(new URL("https://controlclaw.com/two-factor?returnUrl=%2Fdashboard")), "https://controlclaw.com/two-factor?returnUrl=%2Fdashboard");
    assert.equal(remoteAccessUnavailable(process.env), "Remote access is for a self-hosted console.");
  });
});

test("self-hosted with Remote access: links for a person go to the ts.net address, unless asked for on the console's own address", () => {
  withEnv({ SELF_HOSTED: "true", VERCEL_ENV: undefined }, () => {
    assert.equal(consoleBrowserBase("http://localhost:3000"), "http://localhost:3000");
    setConsoleTailnetOrigin(TS);
    assert.equal(consoleBrowserBase("http://localhost:3000"), TS);
    const link = "http://localhost:3000/api/auth/magic-link/verify?token=t&callbackURL=%2Fdashboard";
    assert.equal(browserLink(link, "http://localhost:3000"), `${TS}/api/auth/magic-link/verify?token=t&callbackURL=%2Fdashboard`);
    // Asked for from the Mac itself: it stays on localhost (that browser may not be on the tailnet).
    assert.equal(browserLink(link, "http://localhost:3000", { headers: new Headers({ host: "localhost:3000" }) }), link);
    // Asked for at the ts.net address, or with any other Host: the ts.net one, never the Host's.
    assert.equal(browserLink(link, "http://localhost:3000", { headers: new Headers({ host: "evil.example.com" }) }), `${TS}/api/auth/magic-link/verify?token=t&callbackURL=%2Fdashboard`);
    // A link on another origin is not touched.
    assert.equal(browserLink("https://other.example.com/x", "http://localhost:3000"), "https://other.example.com/x");
    assert.equal(ownPageRedirect(new URL("http://localhost:3000/two-factor?returnUrl=%2Fdashboard")), "/two-factor?returnUrl=%2Fdashboard");
  });
});

test("Remote access needs the console in its container", () => {
  assert.match(remoteAccessUnavailable({ SELF_HOSTED: "true" }) ?? "", /controlclaw console up/);
  assert.equal(remoteAccessUnavailable({ SELF_HOSTED: "true", CC_CONSOLE_CONTAINER: "1", CC_CONSOLE_NETWORK: "controlclaw-console" }), null);
});

test("the tailnet policy: the client's tag owns the three; members to the three on 443 only; nothing tagged is a source; no ssh", () => {
  const p = JSON.parse(tailnetPolicy());
  assert.deepEqual(Object.keys(p.tagOwners).sort(), ["tag:controlclaw", ...Object.values(TAILNET_TAGS)].sort());
  assert.deepEqual(p.tagOwners["tag:controlclaw"], ["autogroup:admin"]);
  for (const t of Object.values(TAILNET_TAGS)) assert.deepEqual(p.tagOwners[t], ["autogroup:admin", "tag:controlclaw"]);
  assert.equal(p.grants.length, 1);
  assert.deepEqual(p.grants[0], { src: ["autogroup:member"], dst: Object.values(TAILNET_TAGS), ip: ["tcp:443"] });
  assert.equal(p.ssh, undefined);
});

test("the connect input: a secret of either kind, a node name that is one DNS label", () => {
  assert.equal(connectRemoteAccessSchema.parse({ secret: "tskey-client-kA1-b2" }).nodeName, "controlclaw");
  assert.equal(connectRemoteAccessSchema.parse({ secret: "tskey-auth-kA1-b2", nodeName: "Mac-Mini" }).nodeName, "mac-mini");
  assert.equal(connectRemoteAccessSchema.safeParse({ secret: "tskey-api-kA1-b2" }).success, false);
  assert.equal(connectRemoteAccessSchema.safeParse({ secret: "tskey-auth-kA1-b2", nodeName: "a.b" }).success, false);
});

test("minting: an OAuth client gets a token, then one key; an auth key is used as it is; refusals are sentences", async () => {
  const seen: { url: string; body: string; auth: string | null }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: String(init.body), auth: new Headers(init.headers).get("authorization") });
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "tok" });
    return Response.json({ key: "tskey-auth-kMINT-abc" });
  }) as unknown as typeof fetch;
  assert.equal(await mintTailnetKey({ kind: "oauth", clientId: "kC", secret: "tskey-client-kC-s" }, "agent", "ControlClaw agent atlas", f), "tskey-auth-kMINT-abc");
  assert.equal(seen[0]!.url, "https://api.tailscale.com/api/v2/oauth/token");
  assert.match(seen[0]!.body, /client_id=kC&client_secret=tskey-client-kC-s&grant_type=client_credentials/);
  assert.equal(seen[1]!.url, "https://api.tailscale.com/api/v2/tailnet/-/keys");
  assert.equal(seen[1]!.auth, "Bearer tok");
  assert.deepEqual(JSON.parse(seen[1]!.body).capabilities.devices.create.tags, [TAILNET_TAGS.agent]);

  // A pasted auth key is the console's own machine's, and never a box's.
  let calls = 0;
  const none = (async () => (calls++, Response.json({}))) as unknown as typeof fetch;
  assert.equal(await mintTailnetKey({ kind: "authkey", key: "tskey-auth-kR-r" }, "console", "x", none), "tskey-auth-kR-r");
  for (const role of ["agent", "firewall"] as const) {
    await assert.rejects(mintTailnetKey({ kind: "authkey", key: "tskey-auth-kR-r" }, role, "x", none), (e: Error) => e instanceof TailnetApiError && /OAuth client only/.test(e.message));
  }
  assert.equal(calls, 0);

  const refuse = (status: number) => (async () => new Response("{\"message\":\"tskey-client-kC-s is bad\"}", { status })) as unknown as typeof fetch;
  await assert.rejects(mintTailnetKey({ kind: "oauth", clientId: "kC", secret: "s" }, "agent", "x", refuse(401)), (e: Error) => e instanceof TailnetApiError && /OAuth client/.test(e.message) && !e.message.includes("tskey"));
  await assert.rejects(mintTailnetKey({ kind: "oauth", clientId: "kC", secret: "s" }, "agent", "x", refuse(403)), /Auth Keys scope \(write\) and the tag tag:controlclaw/);
});

test("a status read: on, failed when logged out or the container is gone, and nothing for a state on the way up", () => {
  const base = { container: "running" as const, dnsName: "controlclaw.tail1234.ts.net", httpsOn: true, ips: [] };
  assert.equal(statusToRow({ ...base, backendState: "Running" })?.state, "on");
  assert.match(String(statusToRow({ ...base, backendState: "Running", httpsOn: false })?.lastError), /HTTPS certificates are off/);
  for (const st of ["Starting", "NoState"]) assert.equal(statusToRow({ ...base, backendState: st }), null, st);
  assert.equal(statusToRow({ ...base, backendState: "NeedsLogin", dnsName: null })?.state, "failed");
  assert.equal(statusToRow({ container: "missing" })?.state, "failed");
  assert.equal(statusToRow({ container: "stopped" })?.state, "failed");
});

test("a firewall beat with more than 64 features still parses (release 1.12.0 sent 64; tailnet_serve is the 65th)", async () => {
  const { firewallHeartbeatSchema } = await import("@/app/(mitm)/lib/firewall.schema");
  const features = Array.from({ length: 64 }, (_, i) => `feature_${i}`).concat("tailnet_serve");
  const beat = firewallHeartbeatSchema.parse({ proxy: "active", features });
  assert.equal(beat.features?.length, 65);
  // More than 256: the beat still parses, with the first 256.
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", features: Array.from({ length: 257 }, (_, i) => `f${i}`) }).features?.length, 256);
});

test("removing a machine: only the one with that name and that role's tag; a box's reported name never removes the console's or another role's", async () => {
  const devices = [
    { nodeId: "n-own", name: "atlas.tail1234.ts.net", tags: ["tag:controlclaw-agent"] },
    { nodeId: "n-console", name: "controlclaw.tail1234.ts.net", tags: ["tag:controlclaw-console"] },
    { nodeId: "n-fw", name: "fw.tail1234.ts.net", tags: ["tag:controlclaw-firewall"] },
    { nodeId: "n-mine", name: "laptop.tail1234.ts.net", tags: [] },
  ];
  const deleted: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "tok" });
    if (url.endsWith("/tailnet/-/devices")) return Response.json({ devices });
    if (init?.method === "DELETE") return deleted.push(url.split("/").pop()!), new Response(null, { status: 200 });
    return new Response("no", { status: 500 });
  }) as unknown as typeof fetch;
  const cred = { kind: "oauth" as const, clientId: "kC", secret: "s" };
  assert.equal(await deleteTailnetDevice(cred, "atlas.tail1234.ts.net.", TAILNET_TAGS.agent, f), "deleted");
  assert.deepEqual(deleted, ["n-own"]);
  // A compromised agent that reported the console's or the firewall's name: matched by the agent's
  // tag only, so neither of those machines is removed.
  assert.equal(await deleteTailnetDevice(cred, "controlclaw.tail1234.ts.net", TAILNET_TAGS.agent, f), "absent");
  assert.equal(await deleteTailnetDevice(cred, "fw.tail1234.ts.net", TAILNET_TAGS.agent, f), "absent");
  // An untagged machine of that name is the owner's own: never touched.
  assert.equal(await deleteTailnetDevice(cred, "laptop.tail1234.ts.net", TAILNET_TAGS.agent, f), "absent");
  assert.deepEqual(deleted, ["n-own"]);
  // The console's own machine, by the console's tag (Turn off).
  assert.equal(await deleteTailnetDevice(cred, "controlclaw.tail1234.ts.net", TAILNET_TAGS.console, f), "deleted");
  const noScope = (async (url: string) => (url.endsWith("/oauth/token") ? Response.json({ access_token: "tok" }) : new Response("no", { status: 403 }))) as unknown as typeof fetch;
  assert.equal(await deleteTailnetDevice(cred, "atlas.tail1234.ts.net", TAILNET_TAGS.agent, noScope), "no-scope");
  assert.equal(await deleteTailnetDevice({ kind: "authkey", key: "k" }, "atlas.tail1234.ts.net", TAILNET_TAGS.agent, f), "no-scope");
  assert.equal(await checkDevicesScope(cred, f), true);
  assert.equal(await checkDevicesScope(cred, noScope), false);
});
