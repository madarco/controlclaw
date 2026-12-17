import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { parseTemplate, TemplateError } from "./schema.js";

const problems = (yaml: string): string[] => {
  try {
    parseTemplate(parse(yaml));
    return [];
  } catch (error) {
    assert.ok(error instanceof TemplateError);
    return error.problems;
  }
};

const SAMPLE = `
name: sales-assistant
description: Answers sales questions.
uses: [bundles/web-search]
steps:
  - id: search
    openclaw.plugin: { package: "@openclaw/brave-search", config: { maxResults: 8 } }
  - id: model
    openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }
  - id: rule
    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: api.hubspot.com, effect: allow } }
  - id: soul
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
  - id: tmux-mouse
    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }
  - id: hubspot-cli
    run: { apply: scripts/apply.sh, verify: scripts/verify.sh }
    needs: [secret:HUBSPOT_TOKEN]
    restart: openclaw
`;

test("a template with every kind is accepted, with the defaults filled in", () => {
  const template = parseTemplate(parse(SAMPLE));
  assert.deepEqual(template.steps.map((s) => s.kind), ["openclaw.plugin", "openclaw.config", "controlclaw.setting", "file", "line", "run"]);
  assert.deepEqual(template.uses, ["bundles/web-search"]);
  const [plugin, , , , , run] = template.steps;
  assert.ok(plugin?.kind === "openclaw.plugin" && plugin.spec.enabled === true);
  assert.ok(run?.kind === "run" && run.spec.timeout === 300 && run.restart === "openclaw");
  assert.deepEqual(run.needs, ["secret:HUBSPOT_TOKEN"]);
});

test("a problem names the step and the field", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: meetings\n    controlclaw.setting: { tool: egress_create_rule, value: {} }"), [
    'step "meetings": unknown field "value" in controlclaw.setting',
  ]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: model\n    openclaw.config: { path: agents.defaults.x }"), ['step "model": "value" is missing in openclaw.config']);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: soul\n    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: yes please }"), [
    'step "soul": "ifMissing" must be a boolean. It is yes please',
  ]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: soul\n    file: { path: SOUL.md, from: files/SOUL.md }\n    restart: nginx"), ['step "soul": "restart" can only be openclaw, not nginx']);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: soul\n    fil: { path: SOUL.md }"), [
    'step "soul": unknown field "fil"',
    'step "soul": has no kind; use one of openclaw.plugin, openclaw.config, openclaw.skill, openclaw.notes, openclaw.schedule, openclaw.mcp, controlclaw.setting, file, line, run',
  ]);
});

test("every problem is reported at once", () => {
  const found = problems("name: Bad Name\nextra: 1\nsteps:\n  - id: a\n    file: { path: x }\n  - id: a\n    line: { file: f, match: '(', line: x }\n  - run: {}");
  assert.deepEqual(found, [
    'unknown field "extra"',
    '"name" must be lowercase letters, digits and dashes',
    'step "a": "from" is missing in file',
    'step "a": "match" must be a regular expression. It is (',
    'step 3: "id" is missing',
  ]);
});

test("a step has one kind, and ids are not repeated", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    file: { path: a, from: b }\n    run: { apply: a, verify: b }"), ['step "x": has 2 kinds (file, run); a step has one']);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    file: { path: a, from: b }\n  - id: x\n    file: { path: a, from: b }"), ['step "x": this id is used twice']);
});

test("paths that leave the template folder are refused", () => {
  for (const path of ["../other/apply.sh", "/etc/passwd", "scripts/../../x", "~/x"])
    assert.deepEqual(problems(`name: a\nsteps:\n  - id: x\n    run: { apply: "${path}", verify: v.sh }`), [`step "x": "apply" must be a path inside the template folder. It is ${path}`]);
});

test("a line that its own match does not find is refused", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    line: { file: f, match: '^set -g mouse', line: 'mouse on' }"), [
    'step "x": "line" must match its own `match`, or the step would never hold. It is mouse on',
  ]);
});

const SECRET = (field: string) => `step "x": "${field}" looks like a secret. A template holds no secrets: name it in "needs", or refer to it as \${NAME}`;

test("a secret written into a template is refused: under a key that names one, in a list, in a line, by its shape", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { id: brave, config: { auth: { apiKey: k7Qm2xLp9Zt4 } } }"), [SECRET("config.auth.apiKey")]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.config: { path: channels.telegram.botToken, value: k7Qm2xLp9Zt4 }"), [SECRET("channels.telegram.botToken")]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { id: p, config: { tokens: [k7Qm2xLp9Zt4, k7Qm2xLp9Zt4x], pin: { password: k7Qm2xLp9Zt4 } } }"), [SECRET("config.tokens.0"), SECRET("config.tokens.1"), SECRET("config.pin.password")]);
  for (const key of ["privateKey", "key", "authorization", "bearer", "HUBSPOT_TOKEN"])
    assert.deepEqual(problems(`name: a\nsteps:\n  - id: x\n    controlclaw.setting: { tool: t, values: { ${key}: k7Qm2xLp9Zt4 } }`), [SECRET(`values.${key}`)]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    line: { file: envrc, match: '^export HUBSPOT_TOKEN=', line: 'export HUBSPOT_TOKEN=k7Qm2xLp9Zt4' }"), [SECRET("line")]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.config: { path: a.note, value: 'use sk-abcdefghijklmnopqrstuv for this' }"), [SECRET("a.note")]);
});

test("a name that is about a secret is not enough: a number, a short word, a setting's word and a data key pass", () => {
  const values = (text: string) => problems(`name: a\nsteps:\n  - id: x\n    controlclaw.setting: { tool: t, values: { ${text} } }`);
  for (const text of ["tokens: 4000", "token: true", "credentials: include", "authorization: required", "keys: [a, b]", "key: value", "password: 1234", "primaryKey: order_id_2026", "sortKey: createdAt2026x", "foreignKey: customer_id_42", "partitionKey: tenant-2026-10", "cacheKey: user-profile-v2x", "idempotencyKey: order-2026-0001", "primary_key: order_id_2026", "hash_key: tenant-2026-10"])
    assert.deepEqual(values(text), [], text);
});

test("a reference to a secret is not a secret", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { id: brave, config: { apiKey: '${BRAVE_API_KEY}', auth: { token: { source: env, id: BRAVE } } } }"), []);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    line: { file: envrc, match: '^export HUBSPOT_TOKEN=', line: 'export HUBSPOT_TOKEN=${HUBSPOT_TOKEN}' }"), []);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.config: { path: a.maxTokens, value: 4000 }"), []);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { id: p, config: { maxTokens: 4000, contextTokens: 2 } }"), []);
});

test("file and line write only in the agent's workspace: every way of naming a place outside it is refused", () => {
  const file = (path: string) => problems(`name: a\nsteps:\n  - id: x\n    file: { path: ${JSON.stringify(path)}, from: f }`)[0] ?? "";
  const line = (path: string) => problems(`name: a\nsteps:\n  - id: x\n    line: { file: ${JSON.stringify(path)}, match: a, line: a }`)[0] ?? "";
  // The home folder, however it is spelled, and anything absolute.
  const outside = ["~/.bashrc", "~/./.bashrc", "~//.bashrc", "~/.profile", "~/.config/systemd/user/x.service", "~/.config/./systemd/user/x.service", "~/.config//fish/config.fish", "~/.npmrc", "~/.gitconfig", "~/.config/git/config", "~/.curlrc", "~/.wgetrc", "~/.local/bin/tool", "~/.openclaw/skills/x/SKILL.md", "~/.openclaw/openclaw.json", "~/.ssh/authorized_keys", "~/.tmux.conf", "~", "~root/x", "/etc/sudoers.d/x", "/home/controlclaw/.bashrc", "C:/x"];
  for (const path of outside) {
    assert.match(file(path), /"path" must be a file in the agent's workspace, like SOUL\.md or notes\/plan\.md\. A file anywhere else is written by a run step/, path);
    assert.match(line(path), /"file" must be a file in the agent's workspace/, path);
  }
  // Leaving the workspace from inside it, and parts that are not names.
  for (const path of ["../.bashrc", "../../.ssh/authorized_keys", "notes/../../.bashrc", "./SOUL.md", "notes/./x.md", "notes//x.md", "notes/", "notes/..", "..", "."]) {
    assert.match(file(path), /"path" must be a plain path inside the agent's workspace: no "\.\.", no "\." and no empty part/, path);
    assert.match(line(path), /"file" must be a plain path inside the agent's workspace/, path);
  }
  assert.match(file("notes\\..\\x"), /must be a plain path with \/ between its parts/);
  for (const path of ["SOUL.md", "notes/SOUL.md", "skills/crm/SKILL.md", ".hidden/notes.md", "a..b/c.md", "file.with.dots"]) assert.deepEqual([file(path), line(path)], ["", ""], path);
});

test("a mode is accepted as 644, 0644 or text, and a wrong one is named", () => {
  const mode = (m: string) => {
    const [step] = parseTemplate(parse(`name: a\nsteps:\n  - id: x\n    file: { path: a, from: f, mode: ${m} }`)).steps;
    return step?.kind === "file" ? step.spec.mode : null;
  };
  assert.deepEqual([mode("644"), mode("0644"), mode("'0755'"), mode("'600'")], ["644", "644", "755", "600"]);
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    file: { path: a, from: f, mode: 999 }"), ['step "x": "mode" must be a file mode like 644 or 0755. It is 999']);
});

test("a plugin id has no dots, and a config path does not start with a dash", () => {
  assert.match(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { id: a.b }")[0] ?? "", /"id" must be a plugin id/);
  assert.match(problems("name: a\nsteps:\n  - id: x\n    openclaw.plugin: { package: openclaw.search }")[0] ?? "", /openclaw.plugin needs an id: the package name has a dot/);
  assert.match(problems("name: a\nsteps:\n  - id: x\n    openclaw.config: { path: --help, value: 1 }")[0] ?? "", /"path" must be a config path/);
});

test("a config step cannot remove a value", () => {
  assert.deepEqual(problems("name: a\nsteps:\n  - id: x\n    openclaw.config: { path: a.b, value: null }"), ['step "x": "value" cannot be null: a template never removes a value']);
});

test("a skill step: a name, an optional folder, on or off", () => {
  const parse = (spec: string) => parseTemplate({ name: "t", steps: [{ id: "s", "openclaw.skill": JSON.parse(spec) }] }).steps[0]?.spec;
  assert.deepEqual(parse('{"name":"house-style","from":"files/skills/house-style"}'), { name: "house-style", from: "files/skills/house-style", enabled: true });
  assert.deepEqual(parse('{"name":"weather","enabled":false}'), { name: "weather", enabled: false });
  assert.deepEqual(parse('{"name":"shopping-amazon"}'), { name: "shopping-amazon", enabled: true });
  for (const bad of ['{"name":"House Style"}', '{"name":"../x"}', '{"name":"a","from":"../skills/a"}', '{"name":"a","from":"/etc"}', '{"name":"a","remove":true}', '{"from":"skills/a"}', '{"name":"constructor"}'])
    assert.throws(() => parse(bad), TemplateError, bad);
});
