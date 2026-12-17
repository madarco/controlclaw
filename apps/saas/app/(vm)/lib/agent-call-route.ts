/**
 * The routes a console call to an adopted agent may take through its firewall (`agent.call`, byoc.md
 * §5). Not `update`: an update goes through the firewall's code (`adopted-update.*`), and the firewall
 * refuses `agent.call update`.
 */
export const AGENT_CALL_ROUTES = ["status", "health", "start", "stop", "restart", "channels-status"] as const;
export type AgentCallRoute = (typeof AGENT_CALL_ROUTES)[number];

/** The vm-agent path of each route, where it is not the route's own name (`cc_contracts::adopt::CALL_ROUTES`). */
const PATH_OF: Partial<Record<AgentCallRoute, string>> = { "channels-status": "channels/status" };

/** `/status` → `status`, `/channels/status` → `channels-status`; null for a path that has no route through the firewall. */
export function agentCallRouteOf(path: string): AgentCallRoute | null {
  const p = path.replace(/^\/+/, "").split(/[?#]/)[0] ?? "";
  return AGENT_CALL_ROUTES.find((r) => (PATH_OF[r] ?? r) === p) ?? null;
}
