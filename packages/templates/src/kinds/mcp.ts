import { readFileSync } from "node:fs";
import type { Specs } from "../schema.js";
import { isObject } from "../util.js";
import { MCP_PLACEHOLDER } from "../ids.js";
import { mcpPlaceholders } from "../schema.js";
import { cli, configWrite, type Cli } from "./openclaw.js";
import { differences, lastLine, logOutput, StepFailure, type Kind } from "./types.js";

/**
 * An MCP server in OpenClaw's config, `mcp.servers.<name>` (docs/plans/template-schedule-mcp-steps.md).
 * Written with `openclaw config patch`, which merges the step's fields into what is there and checks
 * the result. OpenClaw takes a changed server up by itself; nothing restarts.
 *
 * Read from the config file itself, and only read. Neither of OpenClaw's own reads gives a
 * definition as it is written: `openclaw mcp show` prints a `${NAME}` reference already filled in
 * (so a step would never hold once its secret is there, and writing back what was read would put
 * the value in the file), and `openclaw config get` hides every header and `env` value. The file's
 * path is asked of OpenClaw (`openclaw config file`).
 *
 * The step adds and corrects: only the fields it names are compared and written, and what else the
 * definition has stays. The server is not started or called here: the secret a header refers to is
 * usually not on the agent yet.
 */

const READ_MS = 60_000;
const WRITE_MS = 120_000;

/** Every saved server by name, as written in OpenClaw's config file. */
export async function mcpServers(box: Cli): Promise<Record<string, Record<string, unknown>>> {
  const result = await cli(box, ["config", "file"], READ_MS);
  const path = result.stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("/")).pop();
  if (result.code !== 0 || !path) throw new StepFailure(`the MCP servers could not be read: ${result.code === 0 ? "OpenClaw did not say where its config file is" : lastLine(result)}`);
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    // No file yet is no server. A file that is not plain JSON (one written by hand) is not guessed at.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new StepFailure("the MCP servers could not be read: OpenClaw's config file is not plain JSON");
  }
  const servers = isObject(config) && isObject(config.mcp) && isObject(config.mcp.servers) ? config.mcp.servers : {};
  return Object.fromEntries(Object.entries(servers).filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1])));
}

/** In a command server's `env` on a secured agent: where the firewall's certificate is. Ours, not a template's, and never captured. */
export const MCP_CA_ENV = "NODE_EXTRA_CA_CERTS";

/**
 * The step as OpenClaw writes a server. `enabled` is left out: OpenClaw has a server on unless it
 * says `enabled: false`.
 *
 * OpenClaw starts a command with a cleaned environment. On an agent behind a firewall, a program
 * that fetches something first (`npx -y <package>`) then does not trust the firewall's certificate
 * and hangs until OpenClaw gives up on the server. So the certificate's place, which this run was
 * given for the same reason, goes into the server's `env`, unless the step sets it.
 */
export function mcpDefinition(spec: Specs["openclaw.mcp"], box: { env?: Record<string, string> } = {}): Record<string, unknown> {
  const ca = spec.command && box.env?.[MCP_CA_ENV] ? { [MCP_CA_ENV]: box.env[MCP_CA_ENV] } : null;
  const env = ca || spec.env ? { ...ca, ...spec.env } : null;
  return {
    ...(spec.url ? { url: spec.url, ...(spec.transport ? { transport: spec.transport } : {}), ...(spec.headers ? { headers: spec.headers } : {}) } : {}),
    ...(spec.command ? { command: spec.command, ...(spec.args ? { args: spec.args } : {}), ...(env ? { env } : {}) } : {}),
    ...(spec.tools ? { toolFilter: spec.tools } : {}),
    ...(spec.timeout ? { requestTimeoutMs: spec.timeout * 1000 } : {}),
  };
}

/** A server of the other shape is replaced whole: an address and a command in one definition is neither. */
const otherShape = (spec: Specs["openclaw.mcp"], current: Record<string, unknown>) => (spec.url ? "command" in current : "url" in current);

/** The firewall's entry for the organization's server of that name: exactly this agent's firewall gate for it. */
export function isManagedEntry(current: Record<string, unknown> | undefined, gate: string | null): boolean {
  return gate !== null && current?.url === gate && current.transport === "streamable-http";
}

export const openclawMcp: Kind<"openclaw.mcp"> = {
  async diff(step, ctx) {
    const { name, enabled } = step.spec;
    const current = (await mcpServers(ctx))[name];
    if (step.spec.managed) {
      return isManagedEntry(current, ctx.settings.managedMcpUrl(name))
        ? { holds: true, message: `MCP server ${name} is the organization's, through the firewall` }
        : { holds: false, message: `the organization's MCP server ${name} would be given to this agent by the firewall` };
    }
    const what = step.spec.url ? `at ${step.spec.url}` : `run with ${step.spec.command}`;
    if (!current) return { holds: false, message: `no MCP server called ${name}; it would be added, ${what}` };
    const found = otherShape(step.spec, current) ? [`it is ${"url" in current ? "an address" : "a command"}, wanted ${step.spec.url ? "an address" : "a command"}`] : differences(mcpDefinition(step.spec, ctx), current);
    if ((current.enabled !== false) !== enabled) found.push(`it is switched ${enabled ? "off" : "on"}, wanted ${enabled ? "on" : "off"}`);
    return found.length ? { holds: false, message: `MCP server ${name}: ${found.join("; ")}` } : { holds: true, message: `MCP server ${name} is set, ${what}${enabled ? "" : " (off)"}` };
  },
  async apply(step, ctx) {
    const { name, enabled } = step.spec;
    // The firewall writes this entry itself (through the agent's vm-agent) once it gives the server.
    if (step.spec.managed) return ctx.settings.giveMcpServer(name);
    // A part a capture left for a person to write: never put on an agent as it is.
    const unfinished = mcpPlaceholders(step.spec);
    if (unfinished.length) throw new StepFailure(`the MCP server ${name} still has ${MCP_PLACEHOLDER} in its ${unfinished.join(" and its ")}: write what belongs there in the template`);
    const current = (await mcpServers(ctx))[name];
    if (current && otherShape(step.spec, current)) {
      const removed = await cli(ctx, ["mcp", "unset", name], WRITE_MS);
      logOutput(ctx, removed);
      if (removed.code !== 0) throw new StepFailure(`the MCP server ${name} could not be replaced: ${lastLine(removed)}`);
    }
    // Only the step's own fields are sent, on stdin, and OpenClaw merges them into what is there.
    // Nothing that was read from the file is written back: a header someone typed a key into stays
    // in the file and is never on a command line, where every process on the box could read it.
    const definition = { ...mcpDefinition(step.spec, ctx), ...(enabled ? (current?.enabled === false ? { enabled: true } : {}) : { enabled: false }) };
    await configWrite(ctx, ["patch", "--stdin"], JSON.stringify({ mcp: { servers: { [name]: definition } } }));
  },
};
