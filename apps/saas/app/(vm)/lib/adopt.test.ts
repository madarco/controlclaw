/**
 * Unit tests for adopting machines (docs/plans/byoc.md): the code, the egress lines, the bill.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/adopt"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { hmacHex, newAdoptCode, normalizeAdoptCode, REQUEST_TAG, sameHex, signAdoption, RESPONSE_TAG } from "./adopt-code";
import { adoptedAgentView, egressLine, egressOfMode, hostForUrl, pairedAddr, pairUrlFor, splitHostPort, unreachableLine, validPagesAddress } from "./adopted";
import { agentCallRouteOf } from "./agent-call-route";

test("a new code is 12 Crockford characters in groups of four", () => {
  const code = newAdoptCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(normalizeAdoptCode(code)?.length, 12);
});

test("normalize reads O as 0, I and L as 1, and drops dashes and spaces", () => {
  assert.equal(normalizeAdoptCode("4f7k-92qd-xm3p"), "4F7K92QDXM3P");
  assert.equal(normalizeAdoptCode("O1IL 2345 6789"), "011123456789");
  assert.equal(normalizeAdoptCode("short"), null);
  assert.equal(normalizeAdoptCode("UUUU-UUUU-UUUU"), null, "U is not in the alphabet");
});

test("the request proof and the answer's MAC use their own tags", () => {
  const code = "4F7K92QDXM3P";
  const text = '{"v":1}';
  assert.notEqual(hmacHex(code, REQUEST_TAG, text), hmacHex(code, RESPONSE_TAG, text));
  const signed = signAdoption(code, { v: 1, nonce: "n", vm_id: "v", organization_id: "o", organization_name: "O", saas_public_key: "k", console_url: "u", pages_address: null });
  assert.equal(signed.mac, hmacHex(code, RESPONSE_TAG, signed.adoption));
  assert.ok(sameHex(signed.mac, signed.mac));
  assert.equal(sameHex(signed.mac, "zz"), false);
});

test("the egress line never claims a cloud firewall for an adopted agent", () => {
  assert.match(egressLine({ provider: "hetzner" }), /cloud firewall/);
  for (const mode of ["docker", "host", "remote", "proxy"] as const) {
    assert.doesNotMatch(egressLine({ provider: "adopted", adoption: { level: "limited", mode } }), /cloud firewall/);
  }
  assert.match(egressLine({ provider: "adopted", adoption: { level: "limited", mode: "proxy" } }), /^Not enforced/);
  assert.equal(egressOfMode("remote"), "capture");
  assert.equal(egressOfMode(undefined), null);
});

test("an unreachable agent gets one line with its address; a pairing one gets none", () => {
  const reach = { ok: false, at: "2026-12-02T14:02:00.000Z", lastOkAt: null, downSince: "2026-12-02T14:02:00.000Z", error: "timeout" as const };
  assert.equal(unreachableLine("10.77.0.3:3100", reach), "Your firewall cannot reach this agent at 10.77.0.3:3100 since 14:02 UTC: it does not answer.");
  assert.equal(unreachableLine("10.77.0.3:3100", { ...reach, ok: true }), null);
  assert.equal(adoptedAgentView({ provider: "adopted", status: "creating", adoption: { level: "limited" } }, reach)?.unreachable, null);
  assert.equal(adoptedAgentView({ provider: "hetzner", status: "running" }), null);
});

test("the pairing URL brackets an IPv6 address and unwraps an IPv4-mapped one", () => {
  assert.equal(pairUrlFor("fw.example.com", "2001:db8::1"), "http://fw.example.com:8801");
  assert.equal(pairUrlFor(null, "203.0.113.5"), "http://203.0.113.5:8801");
  assert.equal(pairUrlFor(null, "2001:db8::1"), "http://[2001:db8::1]:8801");
  assert.equal(pairUrlFor(null, "::ffff:203.0.113.5"), "http://203.0.113.5:8801");
  assert.equal(pairUrlFor(null, "[2001:db8::1]"), "http://[2001:db8::1]:8801");
  assert.equal(pairUrlFor(null, null), null);
  assert.equal(hostForUrl("fd00::5"), "[fd00::5]");
});

test("host:port splits IPv4, names and bracketed IPv6; a bare IPv6 or a bad port is not one", () => {
  assert.deepEqual(splitHostPort("10.77.0.2:3100"), { host: "10.77.0.2", port: 3100 });
  assert.deepEqual(splitHostPort("[fd00::5]:3100"), { host: "fd00::5", port: 3100 });
  assert.deepEqual(splitHostPort("agent.local:3100"), { host: "agent.local", port: 3100 });
  assert.equal(splitHostPort("fd00::5:3100"), null);
  assert.equal(splitHostPort("10.77.0.2:0"), null);
  assert.equal(splitHostPort("10.77.0.2:70000"), null);
  assert.equal(splitHostPort("10.77.0.2"), null);
});

test("a pages address is a hostname or IPv4 address with no port", () => {
  assert.ok(validPagesAddress("fw.example.com"));
  assert.ok(validPagesAddress("10.0.0.2"));
  assert.equal(validPagesAddress("fw.example.com:8443"), false);
  assert.equal(validPagesAddress("https://fw.example.com"), false);
  assert.equal(validPagesAddress("localhost"), false);
});

test("agent.call routes: only the console's routes, not update (it goes through the firewall's code)", () => {
  assert.equal(agentCallRouteOf("/status"), "status");
  assert.equal(agentCallRouteOf("/restart"), "restart");
  assert.equal(agentCallRouteOf("/channels/status"), "channels-status");
  assert.equal(agentCallRouteOf("/channels/approved"), null);
  assert.equal(agentCallRouteOf("/channels-status"), null);
  assert.equal(agentCallRouteOf("/update?x=1"), null);
});

test("a paired agent's address: its listen address, else its address on 3100 (a WireGuard agent sends none)", () => {
  assert.equal(pairedAddr({ agent_addr: "172.31.252.1:3100", private_ip: "172.31.251.10" }), "172.31.252.1:3100");
  assert.equal(pairedAddr({ agent_addr: null, private_ip: "10.77.0.2" }), "10.77.0.2:3100");
  assert.equal(pairedAddr({ agent_addr: null, private_ip: null }), null);
});
