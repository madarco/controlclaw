import { ALREADY_CURRENT_MARK, ALREADY_CURRENT_TOOL_MESSAGE } from "@/app/(vm)/lib/adopted";
import { UNPAIRED_CONFIRM, UNPAIRED_TOOL_MESSAGE, UNRECOVERABLE_CONFIRM, UNRECOVERABLE_TOOL_MESSAGE, UNRECOVERABLE_WAIT } from "@/app/(vm)/lib/disk-pairing";

/** The oRPC codes a tool result may carry. Anything else becomes INTERNAL_SERVER_ERROR. */
const ERROR_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "TOO_MANY_REQUESTS",
  "INTERNAL_SERVER_ERROR",
  "TIMEOUT",
  "ABORTED",
]);

/**
 * What a failed tool call returns: a known code and a generic message. Never the server's message,
 * a stack or the input; those can carry secrets the caller typed or details of our infrastructure.
 */
/**
 * The refusals a tool result may explain, each with one fixed sentence of ours. The server's own
 * message is never passed on; a reason is listed here only when a caller cannot do anything
 * sensible without knowing it, and the sentence says nothing a caller did not already know.
 */
const REASONS: Record<string, { reason: string; message: string }> = {
  // An agent whose disk is not paired with the firewall (`app/(vm)/lib/disk-pairing.ts`). A connected
  // app is told why and where a person can go on; it is given no way to go on itself.
  [UNPAIRED_CONFIRM]: { reason: "disk_unpaired", message: UNPAIRED_TOOL_MESSAGE },
  [UNRECOVERABLE_CONFIRM]: { reason: "disk_unrecoverable", message: UNRECOVERABLE_TOOL_MESSAGE },
  [UNRECOVERABLE_WAIT]: { reason: "disk_unrecoverable", message: UNRECOVERABLE_TOOL_MESSAGE },
  // An Update of a machine you run that is on the newest release already (byoc.md): nothing to do.
  [ALREADY_CURRENT_MARK]: { reason: "already_current", message: ALREADY_CURRENT_TOOL_MESSAGE },
};

export function toolError(error: unknown, aborted = false): { code: string; message: string; reason?: string } {
  const marker = error && typeof error === "object" && "data" in error ? (error.data as { confirm?: unknown } | null)?.confirm : null;
  const known = !aborted && typeof marker === "string" && Object.hasOwn(REASONS, marker) ? REASONS[marker] : null;
  if (known) return { code: "PRECONDITION_FAILED", reason: known.reason, message: known.message };
  const candidate = error && typeof error === "object" && "code" in error ? error.code : null;
  const code = aborted
    ? "ABORTED"
    : typeof candidate === "string" && ERROR_CODES.has(candidate)
      ? candidate
      : "INTERNAL_SERVER_ERROR";
  return { code, message: "Could not complete this action. Check the console and try again." };
}

/** A Zod failure, without the values or object keys the caller supplied. */
export function invalidInput(issues: ReadonlyArray<{ code: string; message: string }>) {
  return {
    code: "BAD_REQUEST",
    message: "Invalid tool input",
    issues: issues.map((issue) => ({
      code: issue.code,
      message: issue.code === "custom" ? issue.message : "Value does not match the input schema",
    })),
  };
}
