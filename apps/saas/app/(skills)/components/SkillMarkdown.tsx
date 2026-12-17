"use client";

import { SafeMarkdown } from "@/components/SafeMarkdown";
import { splitFrontMatter } from "../lib/org-skills.schema";

/**
 * A skill's `SKILL.md`, rendered for reading (docs/features/skills.md). The file is text someone
 * uploaded, and later text an agent wrote, so it is treated as untrusted:
 * - rendered by `SafeMarkdown` (no raw HTML, safe links only, no images loaded);
 * - the front matter is shown as a small table, not rendered.
 */

/** `frontMatter: false` for Markdown that is not a `SKILL.md` (shared notes): a file that starts with `---` is shown as it is, with no table. */
export function SkillMarkdown({ text, className, frontMatter = true }: { text: string; className?: string; frontMatter?: boolean }) {
  const { front, body } = frontMatter ? splitFrontMatter(text) : { front: [], body: text };
  return (
    <div className={className} data-testid="skill-markdown">
      {front.length ? (
        <dl className="mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-[10px] border border-line bg-bg-2 p-3 text-[12.5px]" data-testid="skill-front-matter">
          {front.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="font-mono text-ink-2">{key}</dt>
              <dd className="text-ink [overflow-wrap:anywhere]">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <SafeMarkdown text={body} />
    </div>
  );
}
