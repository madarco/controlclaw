import type { RuleActivityItem } from "@controlclaw/console-ui/lib/rule-metrics";
import type { RuleType } from "@controlclaw/console-ui/lib/rule-types";

export * from "@controlclaw/console-ui/lib/rule-metrics";

/** Where a row's pencil goes: the rule on Security rules, or its tab. */
export function ruleHref(item: Pick<RuleActivityItem, "type" | "ruleId" | "deleted">): string {
  if (item.type === "email") return "/dashboard/security?type=email#email";
  const base = `/dashboard/security?type=${item.type}`;
  return item.ruleId && !item.deleted ? `${base}&rule=${encodeURIComponent(item.ruleId)}` : base;
}

/** Security rules opened on a type's add dialog. */
export function newRuleHref(type: RuleType): string {
  return type === "email" ? "/dashboard/security?type=email#email" : `/dashboard/security?type=${type}&new=1`;
}
