/**
 * The billing line of the "Change size" confirm step, for an agent or the organization's brain.
 *
 * `delta` is the exact change to this organization's monthly bill, in dollars (`resizeDeltaUsd` in
 * `app/(payments)/lib/billing.ts`). The brain is billed like an agent's extra server: its fee does not
 * depend on the size, its server does, so a resize changes the bill by the server's price difference.
 */
export function resizeBillCopy(opts: { subject: "agent" | "brain"; delta: number; trialing: boolean }): { headline: string; detail: string } {
  const { subject, delta, trialing } = opts;
  const amount = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
  const headline =
    delta === 0
      ? "Your bill doesn’t change."
      : delta > 0
        ? `Your bill goes up by ${amount(delta)} a month.`
        : `Your bill goes down by ${amount(Math.abs(delta))} a month.`;
  const detail =
    delta === 0
      ? subject === "brain"
        ? ""
        : "Small and Standard are both included in your plan."
      : trialing
        ? "Nothing is charged during your free trial. The new price applies when it ends."
        : subject === "brain"
          ? "The brain’s server is billed by its size. Stripe adjusts it for the days left this month."
          : "Stripe adjusts it for the days left this month.";
  return { headline, detail };
}
