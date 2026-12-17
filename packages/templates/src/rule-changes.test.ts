import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTemplate } from "./schema.js";

/**
 * What the bundles PR (#417, commit 279ad55a) changed in two rules that are not about bundles, so
 * the change can be read in one place. Found by running the rules as they were before it and as
 * they are now over the same cases; each case below says what it did before.
 *
 * Both rules are hints, not guarantees (docs/features/agent-templates.md).
 */

const accepts = (raw: unknown) => {
  try {
    parseTemplate(raw);
    return true;
  } catch {
    return false;
  }
};
const args = (...list: string[]) => accepts({ name: "t", steps: [{ id: "s", "openclaw.mcp": { name: "srv", command: "tool", args: list } }] });
const jobs = (a: string, b: string) => accepts({ name: "t", steps: [{ id: "a", "openclaw.schedule": { name: "a", cron: a, message: "m" } }, { id: "b", "openclaw.schedule": { name: "b", cron: b, message: "m" } }] });

test("credential arguments: what passes now and was refused before", () => {
  // After -p, -k and -t, one plain lower-case word. Before, anything after them was refused unless it
  // was a number, a path, an address or one of a few words (stdio, none, oauth, …).
  for (const option of ["-p", "-k", "-t"])
    for (const word of ["prod", "mytable", "insecure", "x", "abc", "anna", "tiger"]) {
      assert.equal(args(option, word), true, `${option} ${word}`);
      assert.equal(args(`${option}=${word}`), true, `${option}=${word}`);
    }
  // So a password that is one plain word passes there (`-p tiger`): the rule cannot tell it from `-p prod`.
});

test("credential arguments: what is refused now and passed before", () => {
  // A word that names a secret, attached to -p, -k or -t. Before, letters attached to a short option passed.
  for (const arg of ["-psecret", "-ppassword", "-ksecret", "-tpassword"]) assert.equal(args(arg), false, arg);
  // Capital -P is treated as -p. Before, it was not looked at.
  for (const list of [["-P", "hunter2"], ["-P=hunter2"], ["-Phunter2"], ["-P", "Pa55"], ["-P", "Prod"], ["-P", "my_table"], ["-Psecret"]]) assert.equal(args(...list), false, list.join(" "));
  // A user with a password after --user and --login, and after -u written with `=`. Before, only `-u anna:tiger`.
  for (const list of [["--user", "anna:tiger"], ["--user=anna:tiger"], ["--login", "anna:tiger"], ["--login=anna:tiger"], ["-u=anna:tiger"]]) assert.equal(args(...list), false, list.join(" "));
  // A header written out with a credential. Before, headers on a command line were not looked at.
  for (const option of ["-H", "--header"])
    for (const header of ["Authorization: Bearer abc", "X-Api-Key: abc123", "Cookie: sid=abc"]) {
      assert.equal(args(option, header), false, `${option} ${header}`);
      assert.equal(args(`${option}=${header}`), false, `${option}=${header}`);
    }
});

test("credential arguments: what did not change", () => {
  // Refused before and now. (The last one by another rule: a `${NAME}` is taken only in a header or the environment of the step, not in an argument.)
  for (const list of [["-p", "hunter2"], ["-p", "Pa55"], ["-p", "secret"], ["-p=password"], ["-k", "secret"], ["--password", "tiger"], ["--password=x"], ["--token", "abc"], ["--pw", "x"], ["--auth", "abc"], ["--api-key", "abc"], ["-u", "anna:tiger"], ["-phunter2secretpw"], ["-H", "Authorization: Bearer ${TOKEN}"]])
    assert.equal(args(...list), false, list.join(" "));
  // Passed before and now.
  for (const list of [["-p", "8080"], ["-p8080"], ["-p", "./path"], ["-p", "stdio"], ["-print"], ["-u", "anna"], ["--user", "anna"], ["-H", "Accept: text/plain"], ["-x", "hunter2"], ["--name", "Pa55"]])
    assert.equal(args(...list), true, list.join(" "));
});

test("job spacing either side of midnight: what passes now and was refused before", () => {
  // Before, a job at 23:58 and one at 00:01 were refused whatever days they named. Now the earlier
  // one's days are moved on by one, and they are refused only when they really meet.
  for (const [a, b] of [
    ["58 23 * * 1", "1 0 * * 4"], // Monday night, Thursday morning
    ["58 23 * * 1", "1 0 * * 1"], // Monday night, Monday morning: a day apart
    ["58 23 * * 1-5", "1 0 * * 0"], // Friday night is followed by Saturday, not Sunday
    ["58 23 * * 1-5", "1 0 * * 1"], // Sunday night is not a weekday
    ["58 23 * * 6,0", "1 0 * * 2"],
    ["1 0 * * 4", "58 23 * * 1"], // the same, named the other way round
    ["59 23 * * 2", "0 0 * * 1"],
    ["58 23 15 * *", "1 0 20 * *"], // days of the month
    ["58 23 1 * *", "1 0 15 * *"],
    ["58 23 30 * *", "1 0 2 * *"],
  ] as const)
    assert.equal(jobs(a, b), true, `${a} with ${b}`);
});

test("job spacing either side of midnight: what is still refused, and nothing is refused that passed before", () => {
  for (const [a, b] of [
    ["58 23 * * 1", "1 0 * * 2"], // Monday night, Tuesday morning
    ["58 23 * * 1-5", "1 0 * * 6,0"], // Friday night, Saturday morning
    ["58 23 * * 0", "1 0 * * 1"], // Sunday night, Monday morning: the week wraps
    ["58 23 * * *", "1 0 * * 4"],
    ["58 23 15 * *", "1 0 16 * *"],
    ["58 23 31 * *", "1 0 1 * *"], // the last day of a month meets the 1st
    ["58 23 28 * *", "1 0 1 * *"], // and so can the 28th, in February
    ["0 8 * * 1", "1 8 * * 1"], // the same day, not across midnight: as before
  ] as const)
    assert.equal(jobs(a, b), false, `${a} with ${b}`);
  assert.equal(jobs("0 8 * * 1", "1 8 * * 4"), true);
});
