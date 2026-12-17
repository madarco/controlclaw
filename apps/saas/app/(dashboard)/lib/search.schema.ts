import { z } from "zod";

export const searchInputSchema = z.object({
  // Mirror the client's MIN_QUERY_LENGTH so the RPC can't be invoked with a
  // single character (which would broadcast a broad `ILIKE '%x%'` across
  // every category).
  q: z.string().trim().min(2).max(200),
});

export type SearchCategory =
  | "agent"
  | "request"
  | "security"
  | "activity"
  | "inbound";

export type SearchResultItem = {
  category: SearchCategory;
  id: string;
  title: string;
  subtitle: string | null;
  href: string;
};

export type SearchGroup = {
  category: SearchCategory;
  label: string;
  items: SearchResultItem[];
};

export type SearchOutput = {
  groups: SearchGroup[];
  totalCount: number;
};

export const CATEGORY_ORDER: ReadonlyArray<{ category: SearchCategory; label: string }> = [
  { category: "agent", label: "Agents" },
  { category: "request", label: "Requests" },
  { category: "security", label: "Security rules" },
  { category: "activity", label: "Activity" },
  { category: "inbound", label: "Channels" },
];

export const PER_CATEGORY_LIMIT = 5;
