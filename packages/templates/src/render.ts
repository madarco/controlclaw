import { parse, stringify } from "yaml";
import type { Todo } from "./schema";

/**
 * A template as the text of a `template.yaml`. For a template a program wrote (a capture): the
 * steps are given as the file has them, `{ id, title, <kind>: { … } }`. Reads nothing from disk; the
 * console imports this file, so its relative imports have no extension (see `bundle.ts`).
 */
export type RawStep = { id: string; title?: string; optional?: boolean; needs?: string[] } & Record<string, unknown>;

export function renderTemplate(template: { name: string; description?: string | null; todo?: Todo[]; steps: RawStep[] }): string {
  const todo = (template.todo ?? []).map((item) => ({ id: item.id, title: item.title, why: item.why, go: item.go, ...(item.secret ? { secret: item.secret } : {}), ...(item.optional ? { optional: true } : {}) }));
  return stringify(
    { name: template.name, ...(template.description ? { description: template.description } : {}), ...(todo.length ? { todo } : {}), steps: template.steps },
    // Long lines stay on one line: a folded script path or instruction line is harder to read than a wide one.
    { lineWidth: 0 },
  );
}

/**
 * The steps of a `template.yaml` as the file has them, for a template somebody else wrote (a
 * capture session) whose steps are merged into one a program renders. Null when the text is not
 * YAML with a list of steps that each have an id. Nothing is validated here: the merged template is.
 */
export function rawSteps(text: string): RawStep[] | null {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch {
    return null;
  }
  const steps = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { steps?: unknown }).steps : null;
  if (!Array.isArray(steps) || !steps.every((step) => step && typeof step === "object" && !Array.isArray(step) && typeof (step as { id?: unknown }).id === "string")) return null;
  return steps as RawStep[];
}
