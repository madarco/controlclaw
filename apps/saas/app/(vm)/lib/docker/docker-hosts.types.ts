import type { DockerHostCheck, DockerHostPublicNames } from "@/lib/db/schema/docker-host";

/** What the page and the tools see of a host. Never the private key. */
export type DockerHostView = {
  id: string;
  name: string;
  kind: "local" | "ssh";
  address: string | null;
  port: number | null;
  user: string | null;
  /** `DOCKER_HOST` for this machine, or `ssh://user@address:port`. */
  where: string;
  publicKey: string | null;
  /** The lines to run on the server (SSH only). */
  setup: string[];
  hostKey: { type: string; fingerprint: string; command: string; trustedAt: string | null } | null;
  lastCheck: DockerHostCheck | null;
  lastCheckedAt: string | null;
  /** How the agents here are named. Null: not chosen yet. */
  publicNames: DockerHostPublicNames | null;
  /** The suffix a new agent here gets (`203-0-113-7.sslip.io`, `agents.example.com`), or null: no public pages. */
  domainSuffix: string | null;
  createdAt: string;
};

/** What is on a host (`dockerHostsUse`). */
export type DockerHostUse = {
  agents: number;
  /** Every box there, its firewall and boxes being deleted included: a removal must forget them. */
  boxes: number;
  /** One agent's `.localhost` name there, or null: none to ask whether this browser trusts the console's CA. */
  localAgentHost: string | null;
};

/** Why the agents' pages on this host cannot open (another program holds the front proxy's port), or null. */
export function pagesProblemOf(check: Pick<DockerHostCheck, "pages"> | null | undefined): string | null {
  return check?.pages && !check.pages.ok ? (check.pages.problem ?? "The agents’ pages on this server can’t open.") : null;
}
