import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSOLE_CONFIGURE, CONSOLE_NAV_ALL, findActiveNavItem, isNavActive, navItemsFor } from "./console-nav";

test("Skills and Shared notes have no sidebar entry of their own", () => {
  const hrefs = CONSOLE_NAV_ALL.map((item) => item.href);
  assert.ok(!hrefs.includes("/dashboard/skills"));
  assert.ok(!hrefs.includes("/dashboard/notes"));
});

test("Templates is active on the templates, skills and notes pages", () => {
  const templates = CONSOLE_CONFIGURE.find((item) => item.label === "Templates")!;
  for (const path of ["/dashboard/templates", "/dashboard/templates/new", "/dashboard/skills", "/dashboard/skills/controlclaw/gog", "/dashboard/notes", "/dashboard/notes/abc/edit"]) {
    assert.ok(isNavActive(path, templates), path);
    assert.equal(findActiveNavItem(path).label, "Templates");
  }
  assert.ok(!isNavActive("/dashboard/security", templates));
  assert.ok(!isNavActive("/dashboard/skillsets", templates));
});

test("an owner's Templates entry opens Templates, a member's opens Skills", () => {
  const forRole = (role: "owner" | "admin" | "member") => navItemsFor(CONSOLE_CONFIGURE, role).find((item) => item.label === "Templates");
  assert.equal(forRole("owner")?.href, "/dashboard/templates");
  assert.equal(forRole("admin")?.href, "/dashboard/templates");
  const member = forRole("member");
  assert.equal(member?.href, "/dashboard/skills");
  assert.ok(isNavActive("/dashboard/notes/abc", member!));
  // An item with a permission and no other link is still hidden.
  assert.ok(!navItemsFor(CONSOLE_CONFIGURE, "member").some((item) => item.href === "/dashboard/security"));
});
