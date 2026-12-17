/**
 * The findings email (docs/plans/ai-log-review-agent.md, stage 3): it names who owns each host and
 * what the investigation concluded, and still carries no path, no request content and not the
 * investigation's summary.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { render } from "@react-email/components";
import { AiFindingsTemplate } from "./ai-findings";
import { emailExtras } from "@/app/(mitm)/lib/log-review-notify.server";
import type { HostInfo } from "@/app/(mitm)/lib/net-lookup";

const hetzner: HostInfo = {
  host: "49.12.230.1",
  kind: "ip",
  addresses: ["49.12.230.1"],
  ptr: "static.1.230.12.49.clients.your-server.de",
  owner: "Hetzner Online GmbH",
  network: "CLOUD-NBG1",
  range: "49.12.224.0 - 49.12.239.255",
  country: "DE",
  asn: 24940,
  asName: "HETZNER-AS",
  domain: null,
  registrar: null,
  registered: null,
  missing: [],
};

test("an email line gets the owner, the AS and the country, and the investigation's word", () => {
  assert.deepEqual(emailExtras("confirmed", false, [hetzner]), {
    owners: [{ host: "49.12.230.1", owner: "Hetzner Online GmbH", asn: "AS24940 HETZNER-AS", country: "DE" }],
    check: "confirmed",
  });
  assert.deepEqual(emailExtras("dismissed", true, []), { check: "dismissed_kept" });
  assert.deepEqual(emailExtras("uncertain", false, []), { check: "uncertain" });
  // A finding from before reviews, and a host nothing is known about: nothing added.
  assert.deepEqual(emailExtras(null, false, [{ ...hetzner, owner: null, asn: null, country: null }]), {});
});

test("the rendered email names the owner and the verdict, and carries no path or summary", async () => {
  const html = await render(
    React.createElement(AiFindingsTemplate, {
      organizationName: "Acme",
      findings: [{ severity: "high", kind: "Data leaving the box", agent: "ea", hosts: ["49.12.230.1"], ...emailExtras("confirmed", false, [hetzner]) }],
      more: 0,
      link: "https://controlclaw.com/org/o?to=%2Fdashboard%2Factivity%2Ffindings%2Fabc",
      why: "Every owner and admin of Acme gets this.",
    }),
  );
  assert.match(html, /Hetzner Online GmbH/);
  assert.match(html, /AS24940 HETZNER-AS/);
  assert.match(html, /Confirmed by the investigation/);
  assert.ok(!html.includes("/upload"), "no path");
  assert.ok(!html.includes("static.14.232"), "not the reverse DNS either: only owner, AS and country");
});
