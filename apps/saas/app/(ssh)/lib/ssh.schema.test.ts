import assert from "node:assert/strict";
import { test } from "node:test";
import { SSH_DEFAULT_HOURS, SSH_MAX_HOURS, SSH_WINDOW_HOURS, sshHoursText, startSupportAccessSchema } from "./ssh.schema";

test("the offered windows are 1, 3, 24, 48 and 72 hours, with 24 the default and 72 the most", () => {
  assert.deepEqual([...SSH_WINDOW_HOURS], [1, 3, 24, 48, 72]);
  assert.equal(SSH_DEFAULT_HOURS, 24);
  assert.equal(SSH_MAX_HOURS, 72);
  assert.ok((SSH_WINDOW_HOURS as readonly number[]).includes(SSH_DEFAULT_HOURS));
  assert.equal(Math.max(...SSH_WINDOW_HOURS), SSH_MAX_HOURS);
});

test("every offered window passes the input schema", () => {
  for (const hours of SSH_WINDOW_HOURS) {
    assert.equal(startSupportAccessSchema.safeParse({ vmId: "vm", hours, note: "x" }).success, true);
  }
  assert.equal(startSupportAccessSchema.safeParse({ vmId: "vm", hours: 0, note: "x" }).success, false);
  assert.equal(startSupportAccessSchema.safeParse({ vmId: "vm", hours: 73, note: "x" }).success, false);
});

test("one hour is singular", () => {
  assert.equal(sshHoursText(1), "1 hour");
  assert.equal(sshHoursText(3), "3 hours");
  assert.equal(sshHoursText(24), "24 hours");
});
