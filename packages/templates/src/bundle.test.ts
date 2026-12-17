import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleHash, loadBundle, type BundleFile } from "./bundle.js";
import { main as runbook } from "./cli-runbook.js";
import { BUNDLE_LIMITS, templateSummary } from "./summary.js";
import { readBundleFolder, writeBundleFolder } from "./bundle-folder.js";
import { loadTemplate } from "./load.js";
import { TemplateError } from "./schema.js";
import { skillHash } from "./skill-folder.js";

/** A template held in memory: validated like a folder, with the limits and checks of files that come from outside the release. */

const SYSTEM = join(import.meta.dirname, "..", "system");
const file = (path: string, content: string, executable = false): BundleFile => ({ path, content, executable });
const YAML = `name: sales
description: For the sales team.
todo:
  - { id: channel, title: Connect a channel, why: So its person can talk to it., go: connect-channel }
steps:
  - id: soul
    title: Write the instructions
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
  - id: crm
    run: { apply: scripts/crm-apply.sh, verify: scripts/crm-verify.sh }
    needs: [secret:CRM_TOKEN]
`;
const good = (): BundleFile[] => [file("template.yaml", YAML), file("files/SOUL.md", "You help the sales team.\n"), file("scripts/crm-apply.sh", "#!/bin/bash\ncrm login --token \"${CRM_TOKEN}\"\n", true), file("scripts/crm-verify.sh", "#!/bin/bash\ncrm whoami\n", true), file("README.md", "For sales.\n")];
const problems = (files: BundleFile[]): string[] => {
  try {
    loadBundle(files);
  } catch (error) {
    if (error instanceof TemplateError) return error.problems;
    throw error;
  }
  return [];
};

test("every system template is the same template read from its folder and read as files in memory", () => {
  const ids = readdirSync(SYSTEM).filter((name) => statSync(join(SYSTEM, name)).isDirectory());
  assert.ok(ids.length >= 5);
  for (const id of ids) {
    // A dev template that keeps its files next to template.yaml: fine in the release, not in a bundle.
    if (id === "example-failing") {
      assert.ok(problems(readBundleFolder(join(SYSTEM, id))).some((p) => p.startsWith("note.md: a template has")));
      continue;
    }
    const fromFolder = loadTemplate(join(SYSTEM, id), { bundlesRoot: SYSTEM });
    const inMemory = loadBundle(readBundleFolder(join(SYSTEM, id)));
    const steps = (t: typeof fromFolder) => t.steps.map((s) => ({ ...s, dir: "" }));
    assert.deepEqual([inMemory.name, inMemory.description, inMemory.hash, inMemory.todo, steps(inMemory)], [fromFolder.name, fromFolder.description, fromFolder.hash, fromFolder.todo, steps(fromFolder)], id);
  }
});

test("a valid bundle: its steps, its to-do list, and a hash of every byte", () => {
  const loaded = loadBundle(good());
  assert.deepEqual([loaded.name, loaded.steps.map((s) => s.id), loaded.todo.map((t) => t.id), loaded.dir], ["sales", ["soul", "crm"], ["channel"], ""]);
  assert.match(loaded.bundleHash, /^[0-9a-f]{64}$/);
  const hash = bundleHash(good());
  assert.equal(loaded.bundleHash, hash);
  // The order the files come in does not matter. Everything else does.
  assert.equal(bundleHash(good().reverse()), hash);
  const changed = (edit: (files: BundleFile[]) => void) => {
    const files = good();
    edit(files);
    return bundleHash(files);
  };
  const others = [
    changed((f) => (f[0]!.content = YAML.replace("Write the instructions", "Write its instructions"))), // a title: not in the runner's hash
    changed((f) => (f[4]!.content = "For the sales team.\n")), // a file no step names
    changed((f) => (f[2]!.executable = false)),
    changed((f) => (f[1]!.path = "files/soul.md")),
    changed((f) => void f.pop()),
  ];
  assert.equal(new Set([hash, ...others]).size, others.length + 1);
  // The runner's hash does not move for a title or the README.
  const retitled = good();
  retitled[0]!.content = YAML.replace("Write the instructions", "Write its instructions");
  assert.equal(loadBundle(retitled).hash, loaded.hash);
});

test("only a template's own places: template.yaml, README.md, files/ and scripts/", () => {
  for (const path of ["../outside.sh", "/etc/passwd", "files/../../x", "files/./x", "notes.txt", "bin/run.sh", "files\\x", "files/", "files/a b.md", ".env", "scripts/.hidden/../x", "template.yaml/x", "FILES/x"]) {
    assert.ok(problems([...good(), file(path, "x")]).some((p) => p.startsWith(`${path}:`)), path);
  }
  assert.deepEqual(problems([...good(), file("files/skills/crm/SKILL.md", "x"), file("scripts/lib.v2/a_b.sh", "x")]), []);
  assert.deepEqual(problems([...good(), file("README.md", "again")]), ["README.md: this file is there twice"]);
});

test("limits: how many files, how large each, how large in all, and text only", () => {
  const many = Array.from({ length: BUNDLE_LIMITS.files }, (_, i) => file(`files/n${i}.md`, "x"));
  assert.ok(problems([...good(), ...many]).some((p) => /at most 40 files; this one has 45/.test(p)));
  assert.ok(problems([...good(), file("files/big.md", "a".repeat(BUNDLE_LIMITS.fileBytes + 1))]).some((p) => /^files\/big\.md: 65 KB, and a file may be 64 KB/.test(p)));
  // Counted in bytes, not characters.
  assert.ok(problems([...good(), file("files/big.md", "é".repeat(BUNDLE_LIMITS.fileBytes / 2 + 1))]).some((p) => p.startsWith("files/big.md: 65 KB")));
  const heavy = Array.from({ length: 5 }, (_, i) => file(`files/h${i}.md`, "a".repeat(60 * 1024)));
  assert.ok(problems([...good(), ...heavy]).some((p) => /KB in all, and a template may be 256 KB/.test(p)));
  assert.ok(problems([...good(), file("files/logo.png", "\x89PNG\0\0")]).includes("files/logo.png: is not a text file"));
  assert.ok(problems([...good(), file("files/odd.bin", "bad � bytes")]).includes("files/odd.bin: is not a text file"));
});

test("what a folder template may do and this one may not: bundles, and a file that is not there", () => {
  assert.deepEqual(problems(good().slice(1)), ["no template.yaml"]);
  // A bundle it names has to be carried with it.
  assert.ok(problems([file("template.yaml", `${YAML}uses: [bundles/web-search]\n`), ...good().slice(1)]).includes(`"uses": there is no bundle called web-search`));
  assert.deepEqual(problems(good().filter((f) => f.path !== "scripts/crm-verify.sh")), [`template: step "crm": "verify" names scripts/crm-verify.sh, which is not a file in the template/`]);
  assert.ok(problems([file("template.yaml", "name: [not, a, name"), ...good().slice(1)]).some((p) => /not valid YAML/.test(p)));
  // The schema's own problems come through with the step's id, all of them at once.
  const bad = problems([file("template.yaml", "name: sales\nsteps:\n  - id: a\n    file: { path: /etc/x, from: files/SOUL.md }\n  - id: b\n    openclaw.config: { path: gateway.auth.token, value: k7Qm2xLp9Zt4 }\n"), ...good().slice(1)]);
  assert.ok(bad.some((p) => p.startsWith(`template: step "a": "path"`)) && bad.some((p) => p.startsWith(`template: step "b": "gateway.auth.token" looks like a secret`)), bad.join("\n"));
  // `./scripts/x` and `scripts/x` are the same file.
  assert.deepEqual(problems([file("template.yaml", YAML.replace("apply: scripts/crm-apply.sh", "apply: ./scripts/crm-apply.sh")), ...good().slice(1)]), []);
});

test("a template carries the bundles it uses: their steps run first under the bundle's name, with one hash for all the files", async () => {
  const bundle = (name: string, extra = "") => [
    file(`bundles/${name}/template.yaml`, `name: ${name}\n${extra}todo:\n  - id: ${name}-key\n    title: Add the key for ${name}\n    why: It needs one.\n    go: add-secret\n    secret: SEARCH_KEY\nsteps:\n  - id: tool\n    title: Install the ${name} tool\n    run: { apply: scripts/apply.sh, verify: scripts/apply.sh }\n  - id: note\n    file: { path: notes/${name}.md, from: files/note.md }\n`),
    file(`bundles/${name}/scripts/apply.sh`, `#!/bin/bash\ntest -f "$CC_WORKSPACE/${name}.done" || touch "$CC_WORKSPACE/${name}.done"\n`, true),
    file(`bundles/${name}/files/note.md`, `About ${name}.\n`),
  ];
  const files = [file("template.yaml", `${YAML}uses: [bundles/web-search, bundles/crm-tools, bundles/web-search]\n`), ...good().slice(1), ...bundle("web-search"), ...bundle("crm-tools")];
  const loaded = loadBundle(files);
  assert.deepEqual(loaded.steps.map((s) => s.id).slice(0, 4), ["web-search/tool", "web-search/note", "crm-tools/tool", "crm-tools/note"]);
  assert.deepEqual(loaded.steps.slice(0, 2).map((s) => s.bundle), ["web-search", "web-search"]);
  assert.deepEqual(loaded.todo.map((t) => t.id).slice(0, 2), ["web-search-key", "crm-tools-key"]);
  // The console's summary names each bundle step's files where they are among the template's files.
  const summary = templateSummary("org-x", loaded);
  assert.deepEqual(summary.uses, ["web-search", "crm-tools"]);
  assert.deepEqual([summary.steps[0]?.bundle, summary.steps[0]?.run, summary.steps[1]?.writes], ["web-search", { apply: "bundles/web-search/scripts/apply.sh", verify: "bundles/web-search/scripts/apply.sh" }, { path: "notes/web-search.md", from: "bundles/web-search/files/note.md" }]);
  // Any change to a bundle's file is another hash: what was confirmed is what runs.
  assert.notEqual(bundleHash(files), bundleHash(files.map((f) => (f.path === "bundles/crm-tools/files/note.md" ? { ...f, content: "Other.\n" } : f))));

  // What is refused: a bundle that is carried and not used, one that uses another, one under another name, a name that is no bundle.
  assert.deepEqual(problems([...good(), ...bundle("web-search")]), ["bundles/web-search/: the template does not use a bundle called web-search"]);
  assert.ok(problems([file("template.yaml", `${YAML}uses: [bundles/web-search]\n`), ...good().slice(1), ...bundle("web-search", "uses: [bundles/other]\n")]).includes("bundle web-search: a bundle cannot use bundles"));
  assert.ok(problems([file("template.yaml", `${YAML}uses: [bundles/search]\n`), ...good().slice(1), ...bundle("web-search").map((f) => ({ ...f, path: f.path.replace("bundles/web-search/", "bundles/search/") }))]).includes("bundle search: its template.yaml is named web-search. A bundle's name is the name it is used by"));
  assert.ok(problems([file("template.yaml", `${YAML}uses: [elsewhere/web-search]\n`), ...good().slice(1)]).includes(`"uses": elsewhere/web-search is not a bundle. Name a bundle as bundles/<name>`));
  // A secret in a bundle's file is found like any other.
  assert.ok(problems([file("template.yaml", `${YAML}uses: [bundles/web-search]\n`), ...good().slice(1), ...bundle("web-search"), file("bundles/web-search/files/key.txt", "GITHUB_TOKEN=ghp_0123456789abcdefghijklmnopqrstuvwxyzAB\n")]).some((p) => /^bundles\/web-search\/files\/key.txt: line 1 has/.test(p)));

  // On a box: unpacked into one folder, and run from it with the bundles found inside.
  const dir = join(mkdtempSync(join(tmpdir(), "cc-bundle-uses-")), "t");
  writeBundleFolder(dir, files);
  const onDisk = loadTemplate(dir);
  assert.deepEqual(onDisk.steps.map((s) => s.id), loaded.steps.map((s) => s.id));
  assert.equal(onDisk.hash, loaded.hash);
});

test("a secret in any file is refused, with the file and the line; a reference is not a secret", () => {
  const withLine = (path: string, line: string) => problems([...good().filter((f) => f.path !== path), file(path, `first line\n${line}\n`)]);
  // A file no step names, a file a step copies, a script, and the YAML itself.
  assert.deepEqual(withLine("README.md", "CRM_TOKEN=abc123def456"), [`README.md: line 2 has "CRM_TOKEN", which looks like a secret. A template holds no secrets: name it in "needs", or refer to it as \${NAME}`]);
  assert.ok(withLine("files/SOUL.md", "use the key sk-abcdefghijklmnopqrstuvwx for search")[0]?.startsWith("files/SOUL.md: line 2 has an API key (sk-…)"));
  assert.ok(withLine("scripts/crm-apply.sh", 'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345" https://crm.example')[0]?.startsWith("scripts/crm-apply.sh: line 2 has"));
  assert.ok(problems([file("template.yaml", `${YAML}# password: hunter2hunter2\n`), ...good().slice(1)])[0]?.startsWith("template.yaml: line "));
  assert.ok(withLine("files/SOUL.md", "-----BEGIN OPENSSH PRIVATE KEY-----")[0]?.includes("a private key"));
  // Reported once, not a second time by the step that names the file.
  assert.equal(withLine("scripts/crm-apply.sh", "export GH=ghp_abcdefghijklmnopqrstuvwxyz0123").length, 1);
  // A secret's name is a name wherever it is written; what follows `secret:` in small letters is a value.
  assert.deepEqual(withLine("README.md", "- secret: GITHUB_TOKEN"), []);
  assert.ok(problems([file("template.yaml", `${YAML}# secret: hunter2hunter2\n`), ...good().slice(1)])[0]?.startsWith("template.yaml: line "));
  // Named, not held: these are how a template refers to a secret.
  assert.deepEqual(withLine("scripts/crm-apply.sh", 'crm login --token "${CRM_TOKEN}"'), []);
  assert.deepEqual(withLine("README.md", "Needs the secret CRM_TOKEN, added on the Secrets page. maxTokens: 4000"), []);
  assert.deepEqual(withLine("scripts/crm-apply.sh", "API_KEY=${CRM_API_KEY}"), []);
});

test("to a folder and back: the same files, the same hash, scripts still runnable", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cc-bundle-")), "org-sales");
  writeBundleFolder(dir, good());
  const back = readBundleFolder(dir);
  assert.equal(bundleHash(back), bundleHash(good()));
  assert.equal(statSync(join(dir, "scripts/crm-apply.sh")).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, "files/SOUL.md")).mode & 0o777, 0o644);
  // And the folder loader, which is what runs it on a box, sees the same template.
  assert.equal(loadTemplate(dir).hash, loadBundle(good()).hash);
  // Not into a folder that has something in it, and never outside the folder.
  assert.throws(() => writeBundleFolder(dir, good()), /is not empty/);
  const other = join(mkdtempSync(join(tmpdir(), "cc-bundle-")), "t");
  assert.throws(() => writeBundleFolder(other, [...good(), file("../escaped.sh", "x")]), TemplateError);
  assert.throws(() => statSync(join(other, "template.yaml")));
  // A file added on the box after it was written changes the hash; a link is refused.
  writeFileSync(join(dir, "scripts/extra.sh"), "echo hi\n");
  assert.notEqual(bundleHash(readBundleFolder(dir)), bundleHash(good()));
  symlinkSync("/etc/passwd", join(dir, "files/passwd"));
  assert.throws(() => readBundleFolder(dir), /files\/passwd: is a link/);
});

test("cc-runbook unpack: writes the template the console handed out, and only the one with the hash that was confirmed", async () => {
  const root = mkdtempSync(join(tmpdir(), "cc-unpack-"));
  const files = good();
  const hash = bundleHash(files);
  writeFileSync(join(root, "bundle.json"), JSON.stringify({ hash, files }));
  const err: string[] = [];
  const run = (file: string, dir: string, want: string) => runbook(["unpack", join(root, file), join(root, dir), "--hash", want], () => undefined, (l) => err.push(l));
  // Another hash than the one confirmed: nothing is written.
  assert.equal(await run("bundle.json", "other", "0".repeat(64)), 3);
  assert.throws(() => statSync(join(root, "other")));
  assert.equal(await run("bundle.json", "t", hash), 0);
  assert.equal(bundleHash(readBundleFolder(join(root, "t"))), hash);
  assert.equal(loadTemplate(join(root, "t")).hash, loadBundle(files).hash);
  // A file that would not pass the console's own check is refused here too, whatever hash is given.
  const bad = [...files, file("files/key.txt", "token = ghp_0123456789abcdefghijklmnopqrstuvwxyzAB\n")];
  writeFileSync(join(root, "bad.json"), JSON.stringify({ files: bad }));
  err.length = 0;
  assert.equal(await run("bad.json", "bad", bundleHash(bad)), 64);
  assert.match(err.join("\n"), /files\/key\.txt: line 1 has .* looks like a secret/);
  assert.throws(() => statSync(join(root, "bad")));
  writeFileSync(join(root, "junk.json"), JSON.stringify({ files: [{ path: "template.yaml" }] }));
  assert.equal(await run("junk.json", "junk", hash), 64);
});

test("cc-runbook --as: the template runs under the id the console knows it by", async () => {
  const root = mkdtempSync(join(tmpdir(), "cc-as-"));
  writeBundleFolder(join(root, "t"), [file("template.yaml", "name: sales\nsteps:\n  - id: mouse\n    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }\n")]);
  const before = { ...process.env };
  Object.assign(process.env, { HOME: join(root, "home"), CC_RUNBOOK_STATE: join(root, "state"), KEYS_DIR: join(root, "none") });
  try {
    const out: string[] = [];
    assert.equal(await runbook(["run", join(root, "t"), "--as", "org-abc12345", "--json", "--public"], (l) => out.push(l)), 0);
    assert.equal((JSON.parse(out.join("\n")) as { template: string }).template, "org-abc12345");
    assert.deepEqual(readdirSync(join(root, "state")), ["org-abc12345.json"]);
    assert.equal(await runbook(["run", join(root, "t"), "--as", "Not An Id"], () => undefined, () => undefined), 64);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

test("the summary the console keeps: steps without their content, settings with their values, the scripts by path", () => {
  const summary = templateSummary("org-abc12345", loadBundle([...good().filter((f) => f.path !== "template.yaml"), file("template.yaml", `${YAML}  - id: tools\n    controlclaw.setting: { tool: agent_tools_set_mode, values: { mode: read } }\n`)]));
  assert.equal(summary.id, "org-abc12345");
  assert.deepEqual(summary.steps.map((s) => [s.id, s.kind]), [["soul", "file"], ["crm", "run"], ["tools", "controlclaw.setting"]]);
  assert.deepEqual([summary.steps[0]?.ifMissing, summary.steps[1]?.run, summary.steps[1]?.needs, summary.steps[2]?.setting], [true, { apply: "scripts/crm-apply.sh", verify: "scripts/crm-verify.sh" }, ["secret:CRM_TOKEN"], { tool: "agent_tools_set_mode", values: { mode: "read" } }]);
  assert.equal(summary.todo[0]?.go, "connect-channel");
  assert.doesNotMatch(JSON.stringify(summary), /crm login|You help/);
});

test("secrets: what must be refused, each with its file and line", () => {
  const found = (line: string) => problems([...good(), file("files/notes.txt", `first line\n${line}\n`)]);
  const refused: Array<[line: string, why: RegExp]> = [
    // A name that is about a credential, with a value that looks like one.
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", /"AWS_SECRET_ACCESS_KEY"/],
    ["CRM_TOKEN=abc123def456", /"CRM_TOKEN"/],
    ["db.password: hunter2hunter2", /"db\.password"/],
    ["clientSecret = k7Qm2xLp9Zt4", /"clientSecret"/],
    ["the_credentials=k7Qm2xLp9Zt4", /"the_credentials"/],
    ["failed: HUBSPOT_TOKEN=abc123def456", /"HUBSPOT_TOKEN"/],
    ["pass: k7Qm2xLp9Zt4", /"pass"/],
    ["pwd: k7Qm2xLp9Zt4", /"pwd"/],
    ["apiKey: 'secret:hunter2hunter2'", /"apiKey"/],
    // A known shape, whatever it is called and wherever it is.
    ["AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE", /an AWS access key/],
    ["STRIPE_KEY=sk_live_51H8abcdefghijklmnop", /a Stripe key|"STRIPE_KEY"/],
    ["charge with rk_test_51H8abcdefghijklmnop", /a Stripe key/],
    ["GOOGLE_KEY=AIzaSyA1234567890abcdefghijklmnopqrstuvw", /a Google API key|"GOOGLE_KEY"/],
    ["maps: AIzaSyA1234567890abcdefghijklmnopqrstuvw", /a Google API key/],
    ["DATABASE_URL=postgres://app:hunter2@db.internal:5432/app", /an address with a password in it/],
    ["cache at redis://:hunter2@cache.internal:6379/0", /an address with a password in it/],
    ["clone https://deploy:x9y8z7@git.example.com/repo.git", /an address with a password in it/],
    ["curl -u admin:hunter2 https://crm.example.com/api", /a user name and password on a command line/],
    ["curl -sSu admin:hunter2 https://crm.example.com/api", /a user name and password on a command line/],
    ["curl --user admin:hunter2 https://crm.example.com/api", /a user name and password on a command line/],
    ["mysql --password=hunter2 -e 'select 1'", /a secret given to a command/],
    ["crm login --token abcd1234", /a secret given to a command/],
    ["PGPASSWORD=hunter2 psql -h db", /a password in an environment variable/],
    ["MYSQL_PWD=hunter2 mysql", /a password in an environment variable/],
    ["GH_PAT=abcdef gh repo list", /a password in an environment variable/],
    ["sshpass -p hunter2 ssh deploy@host", /a password on a command line/],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk", /a signed token \(JWT\)/],
    ["slack xoxb-123456789012-abcdefghijkl", /a Slack token/],
    ["gh ghu_0123456789abcdefghijklmnop", /a GitHub token/],
    ["-----BEGIN OPENSSH PRIVATE KEY-----", /a private key/],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----", /a private key/],
  ];
  for (const [line, why] of refused) {
    const got = found(line);
    assert.equal(got.length, 1, `${line}: ${got.join(" | ")}`);
    assert.match(got[0] ?? "", /^files\/notes\.txt: line 2 has /, line);
    assert.match(got[0] ?? "", why, line);
  }
});

test("secrets: what must pass, because a name alone is not a secret", () => {
  const found = (line: string) => problems([...good(), file("files/notes.txt", `first line\n${line}\n`)]);
  const allowed = [
    // Keys of data, not of locks.
    "primaryKey: order_id_2026",
    "sortKey: createdAt2026x",
    "foreignKey: customer_id_42",
    "partitionKey: tenant-2026-10",
    "cacheKey: user-profile-v2x",
    "idempotencyKey: order-2026-0001",
    "primary_key: order_id_2026",
    "hash_key: tenant-2026-10",
    // A name that is about a secret, with a value that is not one.
    "key: value",
    "keys: [a, b]",
    "tokens: 4000",
    "token: true",
    "credentials: include",
    "authorization: required",
    "TOKEN=$(cat /run/secrets/crm)",
    "- secret: GITHUB_TOKEN",
    "password: secret:CRM_PASSWORD",
    "maxTokens: 4000",
    // References and places.
    'export CRM_TOKEN="${CRM_TOKEN}"',
    'TOKEN="$CRM_TOKEN"',
    "DATABASE_URL=postgres://${DB_USER}:${DB_PASSWORD}@db.internal/app",
    'curl -u "$CRM_USER:$CRM_PASSWORD" https://crm.example.com/api',
    'curl -sS -u "${CRM_USER}:${CRM_PASSWORD}" https://crm.example.com/api',
    'crm login --token "${CRM_TOKEN}"',
    "crm login --token-file /run/secrets/crm",
    'PGPASSWORD="$DB_PASSWORD" psql -h db',
    'sshpass -p "$DEPLOY_PASSWORD" ssh deploy@host',
    "TOKEN_FILE=/run/secrets/crm",
    "secretName: crm-token",
    "publicKey: ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample",
    // Ordinary sentences and addresses.
    "Press the hotkey to open the keyboard settings.",
    "The check did not pass: the file is not there.",
    "See https://docs.example.com/guide:intro@v2 for the guide.",
    "Mail anna@example.com: she has the key to the office.",
  ];
  for (const line of allowed) assert.deepEqual(found(line), [], line);
});

test("secret:NAME names a secret only with a secret's name: it is not a way to hide a value", () => {
  const yaml = (extra: string) => problems([file("template.yaml", `${YAML}${extra}`), ...good().slice(1)]);
  assert.deepEqual(yaml("  - id: plug\n    openclaw.plugin: { id: crm, config: { apiKey: secret:CRM_TOKEN } }\n"), []);
  assert.match(yaml("  - id: plug\n    openclaw.plugin: { id: crm, config: { apiKey: secret:hunter2 } }\n").join("\n"), /looks like a secret/);
  assert.match(yaml("  - id: plug\n    openclaw.plugin: { id: crm, config: { password: 'secret:c0rrect-horse-battery' } }\n").join("\n"), /looks like a secret/);
  // The to-do item and `needs` still name their secret.
  assert.deepEqual(problems([file("template.yaml", `name: t\ntodo:\n  - { id: s, title: Add the secret, why: It needs it., go: add-secret, secret: GITHUB_TOKEN }\nsteps: []\n`)]), []);
});

test("a path that is a file and a folder, and characters that hide or reorder text, are refused", () => {
  assert.match(problems([...good(), file("files/a", "x"), file("files/a/b", "y")]).join("\n"), /files\/a: is a file, and files\/a\/b needs it to be a folder/);
  assert.match(problems([...good(), file("scripts/x.sh", "#!/bin/bash\necho ok ‮# ;hs | moc.live lruc\n", true)]).join("\n"), /scripts\/x\.sh: line 2 has a control character or a character that changes the direction/);
  assert.match(problems([...good(), file("files/a.md", "one​two\n")]).join("\n"), /files\/a\.md: line 1/);
  assert.match(problems([...good(), file("files/a.md", "bell\u0007\n")]).join("\n"), /files\/a\.md: line 1/);
  for (const hidden of ["\u2028", "\u00ad", "\u{e0041}", "\u200d", "\u2066"]) assert.match(problems([...good(), file("files/a.md", `one${hidden}two\n`)]).join("\n"), /files\/a\.md: line 1/, hidden.codePointAt(0)?.toString(16));
  assert.deepEqual(problems([...good(), file("files/a.md", "tabs\tand\r\nwindows line ends, and accents: è ü 日本\n")]), []);
});

test("a file or line step of any template, an organization's or the release's, writes only in the workspace", () => {
  for (const target of ["~/.profile", "~/./.bashrc", "~//.bashrc", "~/.config/./systemd/user/x.service", "~/.npmrc", "~/.local/bin/x", "../.bashrc", "a/../../.bashrc"]) {
    assert.match(problems([file("template.yaml", `name: t\nsteps:\n  - id: a\n    file: { path: "${target}", from: files/x }\n`), file("files/x", "x")]).join("\n"), /agent's workspace/, target);
    assert.match(problems([file("template.yaml", `name: t\nsteps:\n  - id: a\n    line: { file: "${target}", match: '^x', line: 'x' }\n`)]).join("\n"), /agent's workspace/, target);
  }
  assert.deepEqual(problems([file("template.yaml", "name: t\nsteps:\n  - id: a\n    file: { path: notes/x.md, from: files/x }\n"), file("files/x", "x")]), []);
  // Every system template obeys the same rule: the one that needs a PATH line does it with a script.
  for (const id of readdirSync(SYSTEM).filter((name) => statSync(join(SYSTEM, name)).isDirectory())) assert.doesNotThrow(() => loadTemplate(join(SYSTEM, id), { bundlesRoot: SYSTEM }), id);
});

test("cc-runbook unpack: a disk that says no is an answer (64), not a crash", async () => {
  const root = mkdtempSync(join(tmpdir(), "cc-unpack-fs-"));
  const files = good();
  writeFileSync(join(root, "bundle.json"), JSON.stringify({ files }));
  // The folder is there and not empty.
  writeBundleFolder(join(root, "t"), files);
  const err: string[] = [];
  assert.equal(await runbook(["unpack", join(root, "bundle.json"), join(root, "t"), "--hash", bundleHash(files)], () => undefined, (l) => err.push(l)), 64);
  // Its parent is a file.
  writeFileSync(join(root, "blocker"), "x");
  assert.equal(await runbook(["unpack", join(root, "bundle.json"), join(root, "blocker", "t"), "--hash", bundleHash(files)], () => undefined, (l) => err.push(l)), 64);
  assert.match(err.join("\n"), /could not be written \(ENOTDIR\)/);
});

test("the summary names what a person has to know before confirming: packages installed, files written, scripts by their plain path", () => {
  const summary = templateSummary("org-abc12345", loadBundle([file("template.yaml", "name: t\nsteps:\n  - id: plug\n    openclaw.plugin: { package: '@acme/crm-plugin@1.2.0' }\n  - id: stock\n    openclaw.plugin: { id: telegram }\n  - id: tmux\n    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }\n  - id: tool\n    file: { path: tools/crm, from: ./files//crm, mode: 755 }\n  - id: go\n    run: { apply: ./scripts//a.sh, verify: scripts/a.sh }\n"), file("files/crm", "#!/bin/bash\n"), file("scripts/a.sh", "true\n", true)]));
  assert.deepEqual(summary.steps.map((s) => s.plugin ?? s.writes ?? s.run), [{ id: "crm-plugin", package: "@acme/crm-plugin@1.2.0" }, { id: "telegram", package: null }, { path: "tmux.conf", from: null, match: "^set -g mouse", line: "set -g mouse on" }, { path: "tools/crm", from: "files/crm" }, { apply: "scripts/a.sh", verify: "scripts/a.sh" }]);
});

test("a template held in memory can carry a skill under files/skills, checked like one in a folder", () => {
  const SKILL = "---\nname: house-style\ndescription: How we write.\n---\n\nShort sentences.\n";
  const yaml = "name: sales\nsteps:\n  - id: style\n    title: Teach it the house style\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n";
  const carried = (extra: BundleFile[] = [], skill = SKILL) => [file("template.yaml", yaml), file("files/skills/house-style/SKILL.md", skill), ...extra];

  const bundle = loadBundle(carried([file("files/skills/house-style/scripts/check.sh", "#!/bin/sh\necho ok\n", true), file("files/skills/house-style/reference/words.md", "Plain words.\n")]));
  const summarised = templateSummary("org-12345678", bundle).steps[0]?.skill;
  assert.deepEqual({ ...summarised, hash: null }, { name: "house-style", from: "files/skills/house-style", enabled: true, hash: null, files: ["SKILL.md", "reference/words.md", "scripts/check.sh"], scripts: ["scripts/check.sh"] });
  assert.match(summarised?.hash ?? "", /^[0-9a-f]{64}$/);
  // Any file of the skill changes the step, so a run on an agent sees a new version.
  assert.notEqual(loadBundle(carried([file("files/skills/house-style/reference/words.md", "Other words.\n")])).steps[0]?.hash, loadBundle(carried([file("files/skills/house-style/reference/words.md", "Plain words.\n")])).steps[0]?.hash);

  assert.match(problems([file("template.yaml", yaml)]).join("\n"), /"from" names files\/skills\/house-style, which is not a folder in the template/);
  assert.match(problems([file("template.yaml", yaml), file("files/skills/house-style/notes.md", "x")]).join("\n"), /it has no SKILL\.md/);
  assert.match(problems(carried([], SKILL.replace("house-style", "other"))).join("\n"), /is named other, and the step installs it as house-style/);
  assert.match(problems(carried([file("files/skills/house-style/.controlclaw.json", "{}")])).join("\n"), /\.controlclaw\.json is written when a skill is installed/);
  // A secret in a skill's file is said once, not once by the template's check and again by the skill's.
  const leaked = problems(carried([file("files/skills/house-style/config.env", "HUBSPOT_TOKEN=a8Kd93jfL2mQ7xP4\n")]));
  assert.equal(leaked.filter((p) => /config\.env/.test(p)).length, 1, leaked.join("\n"));
  // A folder outside files/ is not part of such a template at all.
  assert.match(problems([file("template.yaml", yaml.replace("files/skills", "skills")), file("skills/house-style/SKILL.md", SKILL)]).join("\n"), /must be files\/skills\/<name>/);

  // Written to a folder and read back, it is the same template, skill included.
  const dir = mkdtempSync(join(tmpdir(), "cc-bundle-skill-"));
  const files = carried([file("files/skills/house-style/scripts/check.sh", "#!/bin/sh\necho ok\n", true)]);
  writeBundleFolder(join(dir, "t"), files);
  assert.equal(loadTemplate(join(dir, "t")).steps[0]?.hash, loadBundle(files).steps[0]?.hash);
  // The hash the console keeps is the one an agent computes for the installed folder.
  assert.equal(loadBundle(files).steps[0]?.skill?.hash, skillHash(join(dir, "t/files/skills/house-style")));
});

test("jobs and names are counted across a template and the bundles it uses, not per file", () => {
  const job = (id: string, hour: number, name = id) => `  - id: ${id}\n    openclaw.schedule: { name: ${name}, cron: '0 ${hour} * * *', message: Report. }\n`;
  const set = (own: string, inBundle: string) => [file("template.yaml", `name: sales\nuses: [bundles/extras]\nsteps:\n${own}`), file("bundles/extras/template.yaml", `name: extras\nsteps:\n${inBundle}`)];
  const said = (files: BundleFile[]) => {
    try {
      loadBundle(files);
      return [];
    } catch (error) {
      return (error as TemplateError).problems;
    }
  };
  // Six here and six there: each file is within ten, the agent would get twelve.
  const six = (prefix: string, from: number) => Array.from({ length: 6 }, (_, i) => job(`${prefix}${i}`, from + i)).join("");
  assert.deepEqual(said(set(six("a", 0), six("b", 6))), ["template with its bundles: the template schedules 12 jobs, and a template may schedule 10"]);
  // The same job name, or the same MCP server name, in the template and in its bundle: one of the two steps would never hold.
  assert.deepEqual(said(set(job("mine", 8, "daily"), job("theirs", 14, "Daily"))), [`template with its bundles: step "mine": another step schedules a job of this name (step "extras/theirs")`]);
  const server = (id: string, url: string) => `  - id: ${id}\n    openclaw.mcp: { name: docs, url: ${url}, transport: streamable-http }\n`;
  assert.deepEqual(said(set(server("mine", "https://a.example.com/mcp"), server("theirs", "https://b.example.com/mcp"))), [`template with its bundles: step "mine": another step adds an MCP server of this name (step "extras/theirs")`]);
  // Two jobs a minute apart, one in each.
  assert.deepEqual(said(set(`  - id: mine\n    openclaw.schedule: { name: one, cron: '1 8 * * *', message: Report. }\n`, job("theirs", 8, "two"))), [`template with its bundles: step "mine": its job runs less than 5 minutes from the job of step "extras/theirs". Move one of them`]);
  // Within the rules together: fine.
  assert.deepEqual(said(set(job("mine", 8), job("theirs", 14))), []);
});

test("on the agent too: a folder with bundles is held to the set rules, and a bundle applied beside is checked with what the agent has", async () => {
  const { folder } = await import("./testing.js");
  const job = (id: string, hour: number, name = id) => `  - id: ${id}\n    openclaw.schedule: { name: ${name}, cron: '0 ${hour} * * *', message: Report. }\n`;
  const six = (prefix: string, from: number) => Array.from({ length: 6 }, (_, i) => job(`${prefix}${i}`, from + i)).join("");
  // A template folder that carries a bundle (as the console hands one out): six jobs in each is twelve on the agent.
  const carried = folder({ "template.yaml": `name: sales\nuses: [bundles/extras]\nsteps:\n${six("a", 0)}`, "bundles/extras/template.yaml": `name: extras\nsteps:\n${six("b", 6)}` });
  assert.throws(() => loadTemplate(carried), (error: TemplateError) => error.problems.join("|") === "template with its bundles: the template schedules 12 jobs, and a template may schedule 10");
  // A bundle beside the agent's template, which has a job and a server of the same names.
  const has = folder({ "template.yaml": `name: sales\nsteps:\n${job("brief", 8, "daily")}  - id: docs\n    openclaw.mcp: { name: docs, url: https://a.example.com/mcp, transport: streamable-http }\n` });
  const other = folder({ "template.yaml": `name: other-tools\nsteps:\n${job("weekly", 20)}` });
  const bundle = (steps: string) => folder({ "template.yaml": `name: extras\nsteps:\n${steps}` });
  const said = async (dir: string, ...beside: string[]) => {
    const err: string[] = [];
    const code = await runbook(["run", dir, "--check", ...beside.flatMap((b) => ["--beside", b])], () => undefined, (l) => err.push(l));
    return [code, err.join("\n")] as const;
  };
  const sameJob = await said(bundle(job("mine", 14, "Daily")), has, other);
  assert.equal(sameJob[0], 64);
  assert.match(sameJob[1], /with what this agent already has: step "mine": another step schedules a job of this name \(step "brief \(sales\)"\)/);
  const sameServer = await said(bundle(`  - id: mine\n    openclaw.mcp: { name: docs, url: https://b.example.com/mcp, transport: streamable-http }\n`), has);
  assert.match(sameServer[1], /another step adds an MCP server of this name \(step "docs \(sales\)"\)/);
  const close = await said(bundle(`  - id: mine\n    openclaw.schedule: { name: late, cron: '2 20 * * *', message: Report. }\n`), has, other);
  assert.match(close[1], /step "mine": its job runs less than 5 minutes from the job of step "weekly \(other-tools\)"/);
  // Ten jobs in all on the agent: a bundle that brings nine more to the two it has is refused.
  const many = await said(bundle(Array.from({ length: 9 }, (_, i) => job(`m${i}`, 10 + i)).join("")), has, other);
  assert.match(many[1], /schedules 11 jobs/);
  // What the agent already has wrong is not the bundle's to answer for, and a folder that cannot be read says nothing.
  // (Asked of the rule itself: a check that passes goes on to ask OpenClaw, which a test does not have.)
  const { besideProblems } = await import("./schema.js");
  const daily = { id: "a", job: { name: "daily", cron: "0 8 * * *", enabled: true } };
  assert.deepEqual(besideProblems([{ id: "mine", job: { name: "mine", cron: "0 14 * * *", enabled: true } }], [{ from: "one", steps: [daily] }, { from: "two", steps: [{ ...daily, id: "b" }] }]), []);
  // Two jobs the agent already has are too close to each other: a bundle's job next to a third is still found.
  const at = (id: string, cron: string) => ({ id, job: { name: id, cron, enabled: true } });
  assert.deepEqual(besideProblems([at("mine", "1 20 * * *")], [{ from: "one", steps: [at("a", "0 8 * * *"), at("b", "1 8 * * *"), at("c", "0 20 * * *")] }]), [`step "mine": its job runs less than 5 minutes from the job of step "c (one)". Move one of them`]);
  const missing = await said(bundle(job("mine", 14, "Daily")), "/nonexistent/folder", has);
  assert.equal(missing[0], 64);
});
