<!-- PR title follows Conventional Commits: feat|fix|docs|chore|refactor(scope): summary -->

## What and why

<!-- What does this change, and what problem does it solve? Link the issue: closes #NNN -->

## UI

<!-- Delete this section when no screen changed. Rules: AGENTS.md in packages/ui, apps/web, apps/mobile, apps/desktop.
Add `Phone: <why>` on a line of its own when the phone twin needs no change (`Web: <why>` for a phone-only change).
Otherwise change both. -->

Screens and states changed:

## Checklist

- [ ] Linked to an issue or discussion (for non-trivial changes)
- [ ] Tests added or updated where behavior changed
- [ ] Schema changes come with a new migration; committed migrations are untouched
- [ ] New environment variables are in `packages/config/src/schema.ts`, and `.env.example` is regenerated (`bun run docs:env`)
- [ ] No API keys, secrets or personal data in code, fixtures or logs
- [ ] I accepted the [Contributor License Agreement](https://github.com/agentes-chat/agentes-chat/blob/main/CLA.md) (the CLA bot asks on your first pull request)
