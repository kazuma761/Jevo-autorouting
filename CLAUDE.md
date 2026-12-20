# Jevo

Jevo is a local model router for coding agents. `jevo-claude` runs
Claude Code through it: Jev picks the model for every turn, and the vendored
`vendor/jev-skill-router` suggests the best-fitting installed skill.

- **Setting this up on a new machine?** Follow [SETUP.md](SETUP.md) step by step. Ask the human
  for every API key; never invent or commit one.
- Build and test: `pnpm install && pnpm build && pnpm test`.
- Everything is named `jevo`: the CLI command, npm package, config and data folders
  (`~/.config/jevo`, `~/.local/share/jevo`), `JEVO_*` env vars, `jevo/*` model ids and
  `x-jevo-*` headers. The upstream project's name appears only in `NOTICE`, which the AGPL
  requires; do not reintroduce it anywhere else.
