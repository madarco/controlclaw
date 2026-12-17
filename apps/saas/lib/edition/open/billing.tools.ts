import type { CatalogTool } from "@/lib/tools/types";

/** No billing tools in a build without `app/(payments)`. */
export const billingTools: readonly CatalogTool[] = [];
