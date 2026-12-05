/**
 * A firewall that is a container on a self-hosted console's own Docker asks for no confirmation
 * code (docs/security-design.md, "Docker boxes of a self-hosted console"). The console holds the
 * Docker socket there, so it is already root on the firewall and on every agent, and a code would
 * protect nothing.
 *
 * The firewall decides it, from its own image marker, never from anything the console sends. It
 * still makes and holds a code, then answers it to the console instead of sending it to a person:
 * `sentVia: "container:123456"` while the change waits, as the dev route's `dev:123456`. The
 * console confirms with it at once and never shows it. A confirmed change records `container`.
 *
 * A firewall without that release sends codes to people as before, so the console shows the code
 * step as before: it acts only on what the firewall answered.
 */

export const CONTAINER_SENT_VIA = "container";

const ANSWERED = /^container:(\d{6})$/;

/** The code a container firewall answered in `sentVia`, or null for any other change. */
export function containerCode(sentVia: string | null | undefined): string | null {
  return (sentVia && ANSWERED.exec(sentVia)?.[1]) || null;
}

/** Whether the change was confirmed, or is being confirmed, with no code from a person. */
export function isContainerSentVia(sentVia: string | null | undefined): boolean {
  return sentVia === CONTAINER_SENT_VIA || containerCode(sentVia) !== null;
}

/**
 * `sentVia` with any code taken out, for showing or storing: `dev:123456` and `container:123456`
 * become `dev` and `container`.
 */
export function sentViaWithoutCode(sentVia: string | null | undefined): string | null {
  if (typeof sentVia !== "string" || !sentVia) return null;
  return sentVia.replace(/^(dev|container):\d+$/, "$1");
}

/** What the code step says instead of asking for a code. */
export const CONTAINER_NO_CODE_TITLE = "No code needed";
export const CONTAINER_NO_CODE_WHY = "This firewall is a container on this console’s Docker, so no code is needed.";
export const CONTAINER_NO_CODE = `${CONTAINER_NO_CODE_WHY} Applying the change…`;

/** How a change confirmed this way reads in lists and in Activity. */
export const CONTAINER_NO_CODE_SHORT = "no code needed: a container on this console’s Docker";

/** " · code via telegram" for a change's line, or how a container firewall's change went. */
export function codeViaLabel(sentVia: string | null | undefined): string {
  if (!sentVia) return "";
  return isContainerSentVia(sentVia) ? ` · ${CONTAINER_NO_CODE_SHORT}` : ` · code via ${sentVia.split(":")[0]}`;
}
