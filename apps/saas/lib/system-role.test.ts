import assert from "node:assert/strict";
import { isSysadmin, toSystemRole } from "./system-role";

assert.equal(toSystemRole("owner"), "owner");
assert.equal(toSystemRole("admin"), "admin");
assert.equal(toSystemRole("user"), null);
assert.equal(toSystemRole(null), null);
assert.equal(toSystemRole(undefined), null);
assert.equal(toSystemRole("Owner"), null);
assert.equal(isSysadmin("owner"), true);
assert.equal(isSysadmin("admin"), true);
assert.equal(isSysadmin(""), false);
assert.equal(isSysadmin("member"), false);
console.log("system-role: ok");
