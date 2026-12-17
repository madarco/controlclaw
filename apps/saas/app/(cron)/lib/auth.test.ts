import assert from "node:assert/strict";
import { cronAuthorized } from "./auth";

const SECRET = "3f0c2b6e9d1a4c7b8e5f2a1d0c9b8a7e";

// No secret configured: nothing gets in, not even an empty bearer or the literal "undefined".
assert.equal(cronAuthorized(`Bearer ${SECRET}`, undefined), false);
assert.equal(cronAuthorized("Bearer ", ""), false);
assert.equal(cronAuthorized("Bearer    ", "   "), false);
assert.equal(cronAuthorized("Bearer undefined", undefined), false);

// No header, or the wrong one.
assert.equal(cronAuthorized(null, SECRET), false);
assert.equal(cronAuthorized(undefined, SECRET), false);
assert.equal(cronAuthorized("", SECRET), false);
assert.equal(cronAuthorized(SECRET, SECRET), false);
assert.equal(cronAuthorized(`Bearer ${SECRET.slice(0, -1)}`, SECRET), false);
assert.equal(cronAuthorized(`Bearer ${SECRET}x`, SECRET), false);
assert.equal(cronAuthorized(`bearer ${SECRET}`, SECRET), false);
assert.equal(cronAuthorized(`Bearer ${SECRET.toUpperCase()}`, SECRET), false);

// The right one.
assert.equal(cronAuthorized(`Bearer ${SECRET}`, SECRET), true);

// A secret stored with a trailing newline still matches the header Vercel sends.
assert.equal(cronAuthorized(`Bearer ${SECRET}`, `${SECRET}\n`), true);

// Reads CRON_SECRET by default.
process.env.CRON_SECRET = SECRET;
assert.equal(cronAuthorized(`Bearer ${SECRET}`), true);
delete process.env.CRON_SECRET;
assert.equal(cronAuthorized(`Bearer ${SECRET}`), false);

console.log("cron auth: ok");
