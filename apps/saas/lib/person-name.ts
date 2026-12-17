/**
 * What to call someone who has not told us their name.
 *
 * Plenty of accounts have none: a magic-link sign-up never asks, so `user.name` is the empty
 * string, not null. `name ?? email` does not catch that — which is why production showed
 * "Welcome" with nothing after it and a blue avatar with no initials at all. Everything that
 * prints a person goes through here so there is one answer to the question.
 */

/** The name, or the local part of the email, or null when there is neither. */
export function personName(name: string | null | undefined, email: string | null | undefined): string | null {
  const named = name?.trim();
  if (named) return named;
  const local = email?.split("@")[0]?.trim();
  return local || null;
}

/** The same, with something safe to print when there is nothing at all. */
export function personLabel(
  name: string | null | undefined,
  email: string | null | undefined,
  fallback = "your account",
): string {
  return personName(name, email) ?? fallback;
}

/**
 * Up to two letters for an avatar. Two words give their initials ("Solo User" → "SU"); one word
 * gives its first two letters ("madarco" → "MA"), because one lonely letter in a circle reads as
 * a rendering fault rather than a person.
 */
export function initialsFrom(name: string | null | undefined, email: string | null | undefined): string {
  const base = personName(name, email);
  if (!base) return "?";
  const words = base.split(/[\s._-]+/).filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0][0]}${words[1][0]}` : (words[0] ?? base).slice(0, 2);
  return letters.toUpperCase();
}
