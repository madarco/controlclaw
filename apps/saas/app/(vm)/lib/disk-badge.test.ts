/**
 * Which disk states put "Disk locked" on a card, and where it links.
 * Run: npx tsx "app/(vm)/lib/disk-badge.test.ts"
 */
import assert from "node:assert/strict";
import { diskLockedBadge, diskSectionHref } from "./disk-badge";

assert.equal(diskLockedBadge("locked"), true, "a locked disk is marked");
assert.equal(diskLockedBadge("unlocked"), false, "an open disk is not");
assert.equal(diskLockedBadge("none"), false, "a plain disk has nothing to open");
assert.equal(diskLockedBadge(null), false, "unknown is not locked");
assert.equal(diskLockedBadge(undefined), false, "missing is not locked");

assert.equal(diskSectionHref({ id: "vm-1", role: "openclaw" }), "/dashboard/agents/vm-1#disk");
assert.equal(diskSectionHref({ id: "vm-2", role: "mitm" }), "/dashboard/firewall#disk");

console.log("disk-badge: ok");
