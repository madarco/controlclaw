import { ORPCError } from "@orpc/server";

/**
 * For a page that reads one row: "there is no such row" becomes null, which the page answers with
 * its not-found page. Any other error is thrown on, so a database that is down is an error page and
 * not "this does not exist".
 */
export function notFoundAsNull(error: unknown): null {
  if (error instanceof ORPCError && error.code === "NOT_FOUND") return null;
  throw error;
}
