import { readFileSync } from "node:fs";
import { NeedsConfirmation, StepFailure, type Diff, type SettingsClient } from "./kinds/types.js";

/**
 * ControlClaw settings from an agent box. The box holds no token: it posts an MCP tool call to its
 * firewall's gate on the private network (port 3940, the address OpenClaw's own ControlClaw tools
 * use), and the firewall signs the call for this agent. The control plane decides: a read follows
 * "Agents can edit ControlClaw settings", and a change is accepted only while an apply an owner
 * confirmed covers this agent and this exact change.
 */

export const GATE_PORT = 3940;
export const READ_TOOL = "setting_read";
export const APPLY_TOOL = "setting_apply";
export const FINISH_TOOL = "setting_finish";
const PRIVATE_IPV4 = /^10\.(?:\d{1,3}\.){2}\d{1,3}$/;
const CALL_MS = 60_000;

export function gateUrl(firewallPrivateIp: string | null): string | null {
  const ip = firewallPrivateIp?.trim() ?? "";
  return PRIVATE_IPV4.test(ip) ? `http://${ip}:${GATE_PORT}/mcp` : null;
}

export function firewallIpFromKeys(keysDir: string): string | null {
  try {
    return readFileSync(`${keysDir}/mitm_box_private_ip`, "utf8").trim();
  } catch {
    return null;
  }
}

/** The JSON-RPC answer, whether the server sent it as JSON or as one event of a stream. */
function answerOf(contentType: string, body: string): { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } } {
  if (!contentType.includes("text/event-stream")) return JSON.parse(body);
  const data = body.split(/\r?\n/).filter((l) => l.startsWith("data:")).pop();
  return JSON.parse((data ?? "").slice(5));
}

/** ControlClaw and the firewall each allow a number of calls a minute. Past it, wait and ask again. */
const BUSY_WAIT_MS = 20_000;
const BUSY_TRIES = 4;
class Busy extends Error {}

export function makeSettingsClient(url: string | null, doFetch: typeof fetch = fetch, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): SettingsClient {
  let id = 0;
  const call = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await once(tool, args);
      } catch (error) {
        if (!(error instanceof Busy)) throw error;
        if (attempt === BUSY_TRIES) throw new StepFailure("too many calls to ControlClaw. Wait a minute and run it again");
        await wait(BUSY_WAIT_MS);
      }
    }
  };
  const once = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (!url) throw new StepFailure("this agent has no firewall, so ControlClaw settings cannot be read or changed from it");
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } }),
        signal: AbortSignal.timeout(CALL_MS),
      });
    } catch (error) {
      throw new StepFailure("the firewall did not answer, so ControlClaw could not be reached", { cause: error });
    }
    if (response.status === 403) throw new StepFailure("the firewall refused the call: this agent is under an emergency stop, or the firewall does not know it");
    if (response.status === 429) throw new Busy();
    if (!response.ok) throw new StepFailure(`ControlClaw could not be reached through the firewall (status ${response.status})`);
    let payload: Record<string, unknown>;
    let isError: boolean;
    try {
      const answer = answerOf(response.headers.get("content-type") ?? "", await response.text());
      if (answer.error) throw new StepFailure(/not found|unknown tool/i.test(answer.error.message ?? "") ? "ControlClaw does not offer template settings to this agent yet" : "ControlClaw refused the call");
      payload = JSON.parse(answer.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
      isError = answer.result?.isError === true;
    } catch (error) {
      if (error instanceof StepFailure) throw error;
      throw new StepFailure("ControlClaw sent an answer that could not be read", { cause: error });
    }
    if (isError && payload.code === "TOO_MANY_REQUESTS") throw new Busy();
    if (isError && payload.code === "NO_GRANT") throw new NeedsConfirmation(typeof payload.message === "string" ? payload.message : "this change needs an owner to confirm the apply");
    // The control plane writes these messages for the person reading the run.
    if (isError) throw new StepFailure(typeof payload.message === "string" ? payload.message : "ControlClaw refused the call");
    return payload;
  };
  return {
    async read(input): Promise<Diff> {
      const answer = await call(READ_TOOL, input);
      return { holds: answer.holds === true, message: typeof answer.message === "string" ? answer.message : answer.holds === true ? "the setting is as wanted" : "the setting differs" };
    },
    async apply(input): Promise<void> {
      await call(APPLY_TOOL, input);
    },
    async finish(runId): Promise<void> {
      await call(FINISH_TOOL, { runId });
    },
    managedMcpUrl(name) {
      return url ? url.replace(/\/mcp$/, `/servers/${name}/mcp`) : null;
    },
    async giveMcpServer(name): Promise<void> {
      if (!url) throw new StepFailure("this agent has no firewall, so it cannot be given the organization's MCP servers");
      // The firewall answers this itself, on the same listener: it holds the servers and the consent.
      let response: Response;
      try {
        response = await doFetch(url.replace(/\/mcp$/, "/servers/give"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
          signal: AbortSignal.timeout(CALL_MS),
        });
      } catch (error) {
        throw new StepFailure("the firewall did not answer, so the MCP server could not be given", { cause: error });
      }
      let answer: { ok?: unknown; message?: unknown } = {};
      try {
        answer = (await response.json()) as typeof answer;
      } catch {
        /* the status says enough */
      }
      if (response.status === 429) throw new StepFailure("too many calls to the firewall. Wait a minute and run it again");
      if (!response.ok || answer.ok !== true) throw new StepFailure(typeof answer.message === "string" ? answer.message.slice(0, 300) : `the firewall did not give the MCP server ${name} (status ${response.status})`);
    },
  };
}
