import type { SkillSetupView } from "../lib/org-skills.schema";

/** What a skill's `controlclaw.yaml` asks for: the ControlClaw settings it sets, with their values, and what a person does afterwards. */
export function SkillSetup({ setup }: { setup: SkillSetupView }) {
  return (
    <div className="space-y-4 text-[13px]" data-testid="skill-setup">
      {setup.steps.length ? (
        <div>
          <h3 className="font-semibold text-ink">ControlClaw settings it sets on an agent</h3>
          <p className="mt-0.5 max-w-[78ch] text-ink-2">Applied only after an owner or admin confirms the install. Each one can only narrow what the agent may do, or add a rule for the agent itself.</p>
          <ul className="mt-2 space-y-2">
            {setup.steps.map((step) => (
              <li key={step.id} className="rounded-[10px] border border-line p-3" data-testid="skill-setup-step">
                <div className="text-ink [overflow-wrap:anywhere]">{step.title}</div>
                <div className="mt-0.5 font-mono text-[12px] text-ink-2">{step.tool}</div>
                <pre className="mt-1.5 overflow-auto rounded-lg bg-bg-2 p-2 font-mono text-[12px] leading-[1.5] text-ink">{step.values}</pre>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {setup.todo.length ? (
        <div>
          <h3 className="font-semibold text-ink">Still to do afterwards</h3>
          <ul className="mt-1.5 space-y-1 text-ink-2">
            {setup.todo.map((item) => (
              <li key={item.id} className="[overflow-wrap:anywhere]" data-testid="skill-setup-todo">
                <span className="text-ink">{item.title}</span> · {item.why}
                {item.optional ? " · optional" : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
