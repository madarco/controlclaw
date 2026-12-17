/**
 * An agent's request to run one console tool (docs/plans/mcp-parity.md, "Agent MCP"). Client-safe:
 * the card reads the stored proposal. Approving runs the same catalog tool, with the same input,
 * as the person who approved, so their role check is the one that decides.
 */
export type CatalogAskProposal = {
  family: "catalog";
  /** The catalog tool, e.g. `agents_resize`. */
  tool: string;
  /** Its full input, checked against the tool's schema when it was asked and again when approved. */
  input: Record<string, unknown>;
  /** The card's title, written by the console, never by the agent. */
  title: string;
  /** The agent it acts on. */
  target: { id: string; name: string; self: boolean };
  /** The agent that asked. */
  agentName: string;
  /** Asked for as a direct change that turned out to widen: said on the card. */
  widening?: boolean;
  /**
   * What the ids in `input` name, read by the console when the agent asked (an app connection's
   * name and account, a Drive folder's name and access): shown on the card instead of the ids.
   */
  details?: Array<[label: string, value: string]>;
  /** Where the code is typed when the change waits for one (a `change_confirm` area). */
  codeArea?: string;
  /** Set when it was approved: what the tool answered (change fields only). */
  result?: { changeId?: string; status?: string };
};

export function isCatalogAsk(proposal: unknown): proposal is CatalogAskProposal {
  return !!proposal && typeof proposal === "object" && (proposal as { family?: unknown }).family === "catalog";
}

/** The input as the card lists it: the target and fixed values left out, the rest as words. */
export function catalogAskFields(proposal: CatalogAskProposal, hidden: readonly string[] = []): Array<[string, string]> {
  return Object.entries(proposal.input)
    .filter(([key]) => !hidden.includes(key))
    .map(([key, value]) => [key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(), typeof value === "string" ? value : JSON.stringify(value)]);
}
