import { z } from "zod";
import { CONSOLE, PUBLIC, catalogTool, consolePage, emptyInput } from "@/lib/tools/catalog-tool";
import { connectRemoteAccessSchema, turnOnAgentSchema, type RemoteAccessView } from "./remote-access.schema";

/**
 * Remote access with Tailscale on a self-hosted console (docs/features/tailscale.md, "Remote access
 * to a console on one machine").
 *
 * - Reading it, turning it off and turning an agent on: WebMCP and the public MCP.
 * - Connecting takes a Tailscale OAuth client secret or auth key: WebMCP only. On the agents' MCP it
 *   is a request a person approves; the secret is never the agent's to give (`personOnly`), so the
 *   approved request answers with the page where the person pastes it.
 * - Turning an agent on is a request on the agents' MCP: it puts the agent's pages on the owner's
 *   tailnet.
 */

const PAGE = "/settings/private-cloud";

function viewOut(v: RemoteAccessView) {
  return {
    unavailable: v.unavailable,
    connected: v.connected,
    credential: v.credential,
    nodeName: v.nodeName,
    state: v.state,
    url: v.url,
    httpsOn: v.httpsOn,
    devicesScope: v.devicesScope,
    lastError: v.lastError,
    agentsJoin: v.agentsJoin,
    firewall: v.firewall,
    agentsOn: v.agentsOn,
    tags: v.tags,
    policy: v.policy,
  };
}

/** The connect tool's input: the secret optional, so an approved agent request can answer with the page. */
const connectToolInput = connectRemoteAccessSchema.extend({
  secret: connectRemoteAccessSchema.shape.secret.optional(),
  requestedBy: z.string().max(64).optional().describe("Left out"),
});

/** No input of its own; `requestedBy` is the agents' request target. */
const requestedByInput = z.object({ requestedBy: z.string().max(64).optional().describe("Left out") });

export const tools = [
  catalogTool({
    name: "remote_access_get",
    surfaces: PUBLIC,
    description:
      "Remote access with Tailscale on a self-hosted console: whether the console is on the owner's tailnet and at which https://….ts.net address, whether HTTPS certificates are on there, whether the firewall can put the agents' pages on the tailnet, how many agents are on it, and the lines to add to the tailnet policy.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: true,
    call: (client, _input, options) => client.remoteAccess.get(undefined, options),
    select: viewOut,
  }),
  catalogTool({
    name: "remote_access_connect",
    surfaces: CONSOLE,
    description:
      "Put this self-hosted console on the owner's tailnet with a Tailscale OAuth client (client ID and tskey-client-… secret, with the Auth Keys and Devices Core scopes (write) and the tag tag:controlclaw, which owns tag:controlclaw-console, -agent and -firewall in the tailnet policy) or a reusable auth key (tskey-auth-…, for the console's own machine only: agents and the firewall need the OAuth client). The console runs its own Tailscale container and is then at https://<nodeName>.<tailnet>.ts.net for every member of the tailnet. Its firewall and, with agentsJoin, each new agent join too, with Tailscale Serve for their pages and no Tailscale SSH.",
    input: connectToolInput,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    agent: {
      target: "requestedBy",
      self: "request",
      personOnly: ["secret", "clientId"],
      what: "Put your console, its firewall and its agents' pages on the owner's Tailscale network, so they can be opened from the owner's other devices",
      title: () => "Turn on Remote access with Tailscale",
    },
    call: async (client, input, options) => {
      if (!input.secret) return consolePage(PAGE, "On Private cloud, under Remote access, press Connect Tailscale, paste the OAuth client's ID and secret, then press Connect.");
      return client.remoteAccess.connect({ clientId: input.clientId, secret: input.secret, nodeName: input.nodeName, agentsJoin: input.agentsJoin }, options);
    },
    select: (r) => ("openInBrowser" in r ? r : viewOut(r)),
  }),
  catalogTool({
    name: "remote_access_refresh",
    surfaces: PUBLIC,
    description:
      "Ask the console's Tailscale container again whether the console is on the tailnet, under which name, and whether HTTPS certificates are on, and keep what it says. Use after changing something in the Tailscale admin console.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, _input, options) => client.remoteAccess.refresh(undefined, options),
    select: viewOut,
  }),
  catalogTool({
    name: "remote_access_disconnect",
    surfaces: PUBLIC,
    description:
      "Turn off Remote access with Tailscale: every agent it put on the tailnet, and the firewall, leave it (a firewall code may be asked for each, as when one leaves by hand; an agent joined by hand with its own key stays), the console's node logs out and its Tailscale container is removed, and the stored credential is deleted. The console is then at its localhost address only. Ask the person first.",
    input: requestedByInput,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    agent: {
      target: "requestedBy",
      self: "request",
      what: "Take your console, its firewall and the agents Remote access put on the owner's Tailscale network off it",
      title: () => "Turn off Remote access with Tailscale",
    },
    call: (client, _input, options) => client.remoteAccess.disconnect(undefined, options),
    select: (r) => ({ ...viewOut(r), left: r.left, loggedOut: r.loggedOut }),
  }),
  catalogTool({
    name: "agents_tailnet_turn_on",
    surfaces: PUBLIC,
    description:
      'Put one agent on the owner\'s tailnet with Remote access with Tailscale on: it joins with a key the console makes, with no Tailscale SSH, and its pages are served at https://<agent>.<tailnet>.ts.net. Needs a firewall that can (an update may come first). Poll change_status with area "tailscale".',
    input: turnOnAgentSchema,
    permission: "manageTailscale",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "tailscale", what: "Put your pages on the owner's Tailscale network, so they can be opened from the owner's other devices", title: (_i, t) => `Put ${t} on the tailnet` },
    call: (client, input, options) => client.remoteAccess.turnOnAgent(input, options),
  }),
];
