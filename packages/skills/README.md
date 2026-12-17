# ControlClaw skills

The skills ControlClaw writes, one folder per skill, as OpenClaw reads them: a `SKILL.md` plus any
scripts and reference files. Plan: [`docs/plans/skills-directory.md`](../../docs/plans/skills-directory.md).
For users: [`apps/saas/docs/features/skills.md`](../../apps/saas/docs/features/skills.md).

| Skill | Goes with | On an agent |
| --- | --- | --- |
| `apify-scraping` | the Apify tools on the `controlclaw` MCP server | every agent |
| `google-account` | `gog` and the Google integration | every agent |
| `agentmail` | `cc-agentmail` | every agent |
| `controlclaw` | the agent's ControlClaw tools (`controlclaw-console`), `cc-perm` and the console | every agent |
| `brain-learn-how-i-talk` | the brain (`gbrain` MCP server), `gog` or `cc-agentmail` | every agent |
| `brain-deep-person-brief` | the brain, web search, `gog` | every agent |
| `brain-team-standup` | the brain and the app tools on the `controlclaw` MCP server | every agent |
| `brain-are-we-dying` | the brain, Stripe on the `controlclaw` MCP server, `gog` | every agent |
| `brain-meeting-notes` | the brain and the meetings in the agent's workspace | every agent |
| `controlclaw-connect` | the `controlclaw` CLI (`packages/cli`) | none of ours: for people who run the standalone firewall (it is exported to the public repo) |

The five `brain-` skills use the organization's brain when the agent is connected to it, and say
what they cannot do without it. They never send mail or posts on their own, and each says how to
schedule it with `openclaw cron add`. For users: the skills doc, "Skills that use the brain".

`STANDALONE_SKILLS` in `src/skills.ts` lists the skills that are not for our agents: staging skips
them and the console does not list them.

The others pair with a program on the box, so they come with the box's release: the Ansible role
copies them into `~/.openclaw/skills/`. `scripts/deploy-skills.sh` stages them into
`controlclaw-ansible`, like `scripts/deploy-vm-agent.sh` does for the agent bundle, and
`scripts/dev-stage-bundles.sh` runs it too. A changed skill reaches a box only after that and an
Update of the box.

Staging writes a `.controlclaw.json` beside each `SKILL.md` (source `controlclaw`, the skill's name,
the hash of the folder). That record is how the agent's skills report tells one of ours from a
folder someone else put there, and whether it was changed on the box.

The console knows these skills by name and by the hash of their folder
(`apps/saas/app/(skills)/lib/builtin-skills.generated.ts`). It lists a skill on an agent as ours
only when both match, whatever the record on the box says. After changing a skill run
`pnpm --filter @controlclaw/skills gen` and commit the result; the test fails until you do.

## Rules

- No file marked as runnable. The role installs every file as 0644, so staging refuses one. Call a
  script as `sh scripts/x.sh` in `SKILL.md`.

- No secrets. `pnpm --filter @controlclaw/skills test` runs the check templates use on every file.
- Nothing here may contain a `-----BEGIN … PRIVATE KEY-----` line, not even as an example: the base
  image build fails on it.
- The folder's name is the skill's `name` in its front matter.
- `controlclaw` is partly generated. Its tool list (between `<!-- tools:start -->` and
  `<!-- tools:end -->` in `SKILL.md`) comes from the agent MCP server, and `references/console-links.md`
  from `apps/saas/lib/tools/parity.ts`. After changing either, run
  `npx tsx -r ./scripts/server-only-shim.cjs scripts/gen-controlclaw-skill.ts` in `apps/saas`, then `gen`
  here. `apps/saas/lib/tools/__tests__/controlclaw-skill.test.ts` fails until you do.
- `agentmail` is the skill of the AgentMail plugin the role pins (`agentmail_plugin_version`, 0.2.2),
  with `openclaw agentmail --` replaced by `cc-agentmail` and a section about the email rules added.
  When the pin changes, take the new plugin's `skills/agentmail/SKILL.md` and make the same changes.
