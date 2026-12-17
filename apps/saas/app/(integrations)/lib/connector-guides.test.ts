/**
 * Unit tests for merging our setup guides over OpenConnector's pinned descriptors.
 *
 * The thing worth protecting is that the merge is a *read-time* overlay: the generated
 * `connector-setup.json` is never written to, and never mutated in memory either — it is one
 * module object shared by every request in the process, so a merge that mutated it would leak
 * one provider's guide into the next request.
 *
 * Run: npx tsx "app/(integrations)/lib/connector-guides.test.ts"
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyConnectorGuides,
  connectorGuide,
  CONNECTOR_GUIDES,
  GUIDED_SERVICES,
  hasConnectorGuide,
  UPSTREAM_CLIENT_SETUP_SERVICES,
} from "./connector-guides";
import { searchCatalog } from "./connector-catalog";
import type { ConnectorAuthDescriptor } from "./connectors.schema";

let fails = 0;
const t = (name: string, fn: () => void | Promise<void>) =>
  Promise.resolve()
    .then(fn)
    .then(
      () => console.log(`  ✅ ${name}`),
      (e) => {
        fails++;
        console.log(`  ❌ ${name} — ${(e as Error).message}`);
      },
    );

// tsx transpiles this to CJS, where `import.meta.dirname` is undefined; `__dirname` is the
// one that is always there under both.
const SETUP_JSON = join(__dirname, "connector-setup.json");
const rawSetup = () => JSON.parse(readFileSync(SETUP_JSON, "utf8")) as Record<string, ConnectorAuthDescriptor[]>;

/** The shape the pinned file has for a provider whose descriptor carries no `clientSetup`. */
const plainOauth = (): ConnectorAuthDescriptor[] => [
  { type: "oauth2", clientFields: [{ key: "clientId", label: "Client ID", inputType: "text", required: true, secret: false }], scopes: ["read"] },
];

async function main() {
  console.log("\nMerging a guide over a descriptor");

  await t("a guide is added where the descriptor has no clientSetup of its own", () => {
    const merged = applyConnectorGuides("github", plainOauth());
    assert.equal(merged[0].type, "oauth2");
    const setup = merged[0].type === "oauth2" ? merged[0].clientSetup : null;
    assert.ok(setup, "github should get a clientSetup");
    assert.equal(setup?.source, "controlclaw");
    assert.ok((setup?.steps.length ?? 0) >= 3);
    assert.ok(setup?.docsUrl?.startsWith("https://docs.github.com/"));
  });

  await t("the override wins over a clientSetup the provider shipped", () => {
    // outlook_calendar is one of the 11 providers whose upstream descriptor already has one.
    const raw = rawSetup().outlook_calendar;
    const upstream = raw.find((a) => a.type === "oauth2");
    assert.ok(upstream && upstream.type === "oauth2" && upstream.clientSetup, "fixture should carry an upstream clientSetup");
    const ours = CONNECTOR_GUIDES.outlook_calendar?.oauth2;
    assert.ok(ours);

    const merged = applyConnectorGuides("outlook_calendar", raw);
    const setup = merged[0].type === "oauth2" ? merged[0].clientSetup : null;
    assert.deepEqual(setup?.steps, ours?.steps, "our steps replace the provider's, they do not append to them");
    assert.equal(setup?.source, "controlclaw");
    assert.ok(setup?.pitfalls?.some((p) => p.includes("AADSTS50011")));
  });

  await t("the descriptor is kept where the override says nothing", () => {
    // A guide section with steps but no docsUrl keeps the provider's docsUrl.
    const descriptor: ConnectorAuthDescriptor[] = [
      { type: "oauth2", clientFields: [], clientSetup: { docsUrl: "https://provider.example/setup", steps: ["Theirs."] } },
    ];
    const guide = { oauth2: { steps: ["Ours."] } };
    const merged = applyWith(descriptor, guide);
    const setup = merged[0].type === "oauth2" ? merged[0].clientSetup : null;
    assert.deepEqual(setup?.steps, ["Ours."]);
    assert.equal(setup?.docsUrl, "https://provider.example/setup");
  });

  await t("a provider we wrote nothing for is returned untouched, with its own setup marked as the provider's", () => {
    const raw = rawSetup().box;
    const merged = applyConnectorGuides("box", raw);
    const setup = merged[0].type === "oauth2" ? merged[0].clientSetup : null;
    assert.equal(setup?.source, "provider");
    assert.ok(setup?.steps.some((s) => s.includes("Box Developer Console")));
    assert.equal(setup?.pitfalls, undefined, "we add nothing of our own to a provider we have no guide for");
  });

  await t("an unknown service is ignored rather than throwing", () => {
    const input = plainOauth();
    const merged = applyConnectorGuides("not_a_real_provider_9000", input);
    assert.deepEqual(merged, input);
    assert.equal(connectorGuide("not_a_real_provider_9000"), null);
    assert.equal(hasConnectorGuide("not_a_real_provider_9000"), false);
  });

  await t("a no_auth descriptor is passed through", () => {
    const input: ConnectorAuthDescriptor[] = [{ type: "no_auth" }];
    assert.deepEqual(applyConnectorGuides("github", input), input);
  });

  await t("only the credential type the guide is about gets it", () => {
    // Stripe has an api_key guide and no OAuth one; a made-up oauth2 entry must stay bare.
    const input: ConnectorAuthDescriptor[] = [
      { type: "api_key", fields: [{ key: "apiKey", label: "Key", inputType: "password", required: true, secret: true }] },
      { type: "oauth2", clientFields: [] },
    ];
    const merged = applyConnectorGuides("stripe", input);
    assert.equal(merged[0].type === "api_key" ? merged[0].clientSetup?.source : null, "controlclaw");
    assert.equal(merged[1].type === "oauth2" ? merged[1].clientSetup : "missing", undefined);
  });

  await t("GitHub gets a different guide for the OAuth app and for the fine-grained token", () => {
    const merged = applyConnectorGuides("github", rawSetup().github);
    const oauth = merged.find((a) => a.type === "oauth2");
    const apiKey = merged.find((a) => a.type === "api_key");
    const oauthSteps = oauth?.type === "oauth2" ? oauth.clientSetup?.steps.join(" ") : "";
    const keySteps = apiKey?.type === "api_key" ? apiKey.clientSetup?.steps.join(" ") : "";
    assert.ok(oauthSteps?.includes("OAuth Apps"));
    assert.ok(keySteps?.includes("Fine-grained tokens"));
    assert.notDeepEqual(oauthSteps, keySteps);
  });

  console.log("\nThe generated catalog is never touched");

  await t("the merge mutates neither the descriptors it is given nor the imported JSON", () => {
    const before = readFileSync(SETUP_JSON, "utf8");
    const raw = rawSetup();
    const github = raw.github;
    const snapshot = JSON.parse(JSON.stringify(github)) as ConnectorAuthDescriptor[];
    const merged = applyConnectorGuides("github", github);
    assert.deepEqual(github, snapshot, "the input array's entries are unchanged");
    assert.notEqual(merged[0], github[0], "each descriptor is copied, not written through");
    assert.equal(readFileSync(SETUP_JSON, "utf8"), before, "connector-setup.json is not written");
  });

  await t("merging the same provider twice gives the same answer", () => {
    const once = applyConnectorGuides("github", rawSetup().github);
    const twice = applyConnectorGuides("github", rawSetup().github);
    assert.deepEqual(once, twice);
  });

  console.log("\nEvery guide points at a provider this build knows");

  await t("each guided service exists in the pinned catalog and offers the credential type its guide is about", () => {
    const raw = rawSetup();
    for (const [service, guide] of Object.entries(CONNECTOR_GUIDES)) {
      const descriptors = raw[service];
      assert.ok(descriptors, `${service} is not in connector-setup.json`);
      for (const type of Object.keys(guide)) {
        assert.ok(descriptors.some((d) => d.type === type), `${service} has no ${type} descriptor for its guide`);
      }
    }
  });

  await t("every guide has steps, a docsUrl and no empty step", () => {
    for (const [service, guide] of Object.entries(CONNECTOR_GUIDES)) {
      for (const [type, section] of Object.entries(guide)) {
        assert.ok(section.steps.length >= 2, `${service}.${type} needs steps`);
        assert.ok(section.docsUrl?.startsWith("https://"), `${service}.${type} needs a docsUrl`);
        for (const step of section.steps) assert.ok(step.trim().length > 10, `${service}.${type} has a thin step`);
      }
    }
  });

  await t("per-field help names fields the provider actually declares", () => {
    const raw = rawSetup();
    for (const [service, guide] of Object.entries(CONNECTOR_GUIDES)) {
      for (const [type, section] of Object.entries(guide)) {
        const descriptor = raw[service].find((d) => d.type === type);
        assert.ok(descriptor);
        const keys = new Set(
          descriptor.type === "oauth2" ? descriptor.clientFields.map((f) => f.key) : descriptor.type === "no_auth" ? [] : descriptor.fields.map((f) => f.key),
        );
        for (const key of Object.keys(section.help ?? {})) {
          assert.ok(keys.has(key), `${service}.${type} has help for an unknown field "${key}"`);
        }
      }
    }
  });

  console.log("\nThe catalog picker's guide signal");

  await t("the hard-coded list of upstream clientSetup providers still matches the pinned catalog", () => {
    // It is hard-coded so the 700 KB setup file stays out of the search path. This is the check
    // that catches a catalog regeneration adding or dropping one.
    const raw = rawSetup();
    const actual = Object.entries(raw)
      .filter(([, descriptors]) => descriptors.some((d) => d.type !== "no_auth" && !!d.clientSetup))
      .map(([service]) => service)
      .sort();
    assert.deepEqual([...UPSTREAM_CLIENT_SETUP_SERVICES].sort(), actual);
  });

  await t("the marker means what the dialog renders: our guides and the catalog's own", () => {
    for (const service of Object.keys(CONNECTOR_GUIDES)) assert.ok(GUIDED_SERVICES.has(service), service);
    for (const service of UPSTREAM_CLIENT_SETUP_SERVICES) assert.ok(GUIDED_SERVICES.has(service), service);
    // box has no guide of ours, but its descriptor carries one, so its card is marked too.
    assert.equal(hasConnectorGuide("box"), false);
    assert.ok(GUIDED_SERVICES.has("box"));
  });

  await t("searching “guide” lists exactly the guided providers", () => {
    const hits = searchCatalog("guide", "", 60);
    assert.equal(hits.length, GUIDED_SERVICES.size);
    assert.deepEqual(new Set(hits.map((p) => p.service)), new Set(GUIDED_SERVICES));
    assert.ok(hits.every((p) => p.guide));
  });

  await t("an ordinary search still works and marks each hit either way", () => {
    const guided = searchCatalog("github", "", 10).find((p) => p.service === "github");
    assert.ok(guided, "github should be found by name");
    assert.equal(guided?.guide, true);
    // Gitea looks like GitHub and has no guide: the flag is false, never left undefined.
    const plain = searchCatalog("gitea", "", 10).find((p) => p.service === "gitea");
    assert.ok(plain, "gitea should be found by name");
    assert.equal(plain?.guide, false);
  });

  await t("“guide” respects the category filter", () => {
    const hits = searchCatalog("guide", "Developer Tools", 60);
    assert.ok(hits.length > 0);
    assert.ok(hits.every((p) => p.categories.includes("Developer Tools") && GUIDED_SERVICES.has(p.service)));
    assert.ok(hits.length < GUIDED_SERVICES.size, "the filter has to actually narrow it");
  });

  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

/** `applyConnectorGuides` for a guide that is not in the shipped table, to test the merge rules. */
function applyWith(auth: ConnectorAuthDescriptor[], guide: { oauth2?: { steps: string[]; docsUrl?: string } }): ConnectorAuthDescriptor[] {
  const service = "__test_provider__";
  const table = CONNECTOR_GUIDES as Record<string, unknown>;
  table[service] = guide;
  try {
    return applyConnectorGuides(service, auth);
  } finally {
    delete table[service];
  }
}

void main();
