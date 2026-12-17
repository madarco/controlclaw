import assert from "node:assert/strict";
import { loginsNeedUpdate, LOGINS_NEED_UPDATE } from "./logins-availability";

// Website logins on the Secrets page: a firewall that is online but does not say it keeps logins
// (older than 1.3.0) needs an update; one that is offline did not answer, whatever its version.
const now = new Date("2026-10-09T12:00:00Z");
const seen = (secondsAgo: number) => new Date(now.getTime() - secondsAgo * 1000);
const access = (logins?: boolean) => ({ at: now.toISOString(), open: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0, ...(logins === undefined ? {} : { logins }) });

assert.equal(loginsNeedUpdate({ access: access(), lastSeenAt: seen(10) }, now, 2 * 60_000), true, "online, no logins feature");
assert.equal(loginsNeedUpdate({ access: null, lastSeenAt: seen(10) }, now, 2 * 60_000), true, "online, never reported its features");
assert.equal(loginsNeedUpdate({ access: access(false), lastSeenAt: seen(10) }, now, 2 * 60_000), true);
assert.equal(loginsNeedUpdate({ access: access(true), lastSeenAt: seen(10) }, now, 2 * 60_000), false, "online and current");
assert.equal(loginsNeedUpdate({ access: access(), lastSeenAt: seen(600) }, now, 2 * 60_000), false, "offline: the firewall did not answer");
assert.equal(loginsNeedUpdate({ access: null, lastSeenAt: null }, now, 2 * 60_000), false);
assert.match(LOGINS_NEED_UPDATE, /^Update your firewall to use website logins/);
console.log("logins availability: update vs did not answer passed");
