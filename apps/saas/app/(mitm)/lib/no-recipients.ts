import { CODE_RECIPIENTS_ANCHOR } from "@controlclaw/console-ui/lib/no-recipients";

export { CODE_RECIPIENTS_ANCHOR, isNoRecipients, showCodeRecipients } from "@controlclaw/console-ui/lib/no-recipients";

/** "Who gets confirmation codes" on the Firewall page, from any other page. It links on to Inbound. */
export const CODE_RECIPIENTS_PATH = "/dashboard/firewall";
export const CODE_RECIPIENTS_HREF = `${CODE_RECIPIENTS_PATH}#${CODE_RECIPIENTS_ANCHOR}`;

/**
 * Whether the firewall said, on its last beat, that nobody gets confirmation codes.
 *
 * `vm.codeRecipients` mirrors the firewall's own list (`app/(mitm)/lib/firewall.rpc.ts`). The
 * firewall decides again when a change reaches it, so this only lets the console say beforehand what
 * will happen. A firewall that never reported the list reads as "somebody gets codes", the strict
 * answer.
 */
export function nobodyGetsCodes(box: { codeRecipients?: { approved?: unknown[] | null } | null } | null | undefined): boolean {
  const reported = box?.codeRecipients;
  return !!reported && (reported.approved?.length ?? 0) === 0;
}
