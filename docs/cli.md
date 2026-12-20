# CLI

Every command works against the same `~/.config/jevo/config.json` the dashboard edits.

- `jevo` / `jevo serve` — start the local proxy (default). On macOS this installs a LaunchAgent; on Linux and Windows it starts a detached background process (pid in `~/.local/share/jevo/serve.pid`). Either way it returns once the router answers. Use `--foreground` for an attached process (systemd units, containers, `pnpm dev`)
- `jevo stop [--uninstall]` — stop the background router (on macOS, `--uninstall` also removes the LaunchAgent)
- `jevo status` — background state (the LaunchAgent on macOS), pid, and recent serve log
- `jevo init` — setup wizard for the first provider (non-interactive: writes an example config)
- `jevo add [provider]` — add or update a provider; interactive picker, live model discovery, auto tiers
- `jevo providers` — list configured providers with key source and model count
- `jevo remove <provider> [--keep-key]` — remove a provider and its stored key
- `jevo report` — spend, cache hit rate, brain-decided turns, and savings vs the baseline model
- `jevo doctor [--network]` — config, providers, tiers, ledger, catalog, pricing health
- `jevo models [--refresh]` — discovered models per provider (hits each provider's `/models`)
- `jevo models --sync` — append newly discovered model ids into `config.json` (same pass `serve` runs in the background)
- `jevo pricing [--refresh]` — price table source and size; `--refresh` pulls from models.dev
- `jevo quota [--refresh]` — per-provider quota windows, reset times, and 30-day spend
- `jevo update [--check]` — check for or install the latest release through the detected package manager
- `jevo launch claude [--model M] [--] [args…]` — run Claude Code through Jevo (Ollama-style env remap)

`serve` also accepts `--tunnel` and `--no-tunnel` to force the public endpoint on or off for that run (these imply foreground on macOS); see [tunnel.md](tunnel.md). Background serve logs to `~/.local/share/jevo/serve.log`.

### Claude Code

Same approach as `ollama launch claude`: point Claude Code at the local Anthropic-compatible endpoint and remap Opus / Sonnet / Haiku onto Jevo models.

```bash
# one-shot (does not change ~/.claude/settings.json)
jevo launch claude
jevo launch claude --model jevo/auto -- -p "summarize this repo"

# or Connect Claude on the Clients page — writes Desktop + ~/.claude/settings.json
# so both the app and a plain `claude` keep using Jevo until you Restore
```

In `/model` you should see **Jevo Auto** (and Haiku labeled **Jevo Utility** when that routing exists). The built-in Sonnet/Opus/Haiku aliases resolve to those same models.

Running from a source checkout, prefix these with `node dist/cli.mjs`:

```bash
node dist/cli.mjs
node dist/cli.mjs report
```

## Dashboard routes

The local server ships a React + Tailwind dashboard:

- `/` — overview: agent endpoint, savings, cache hit rate, tier summary, provider limits
- `/providers` — add/edit/remove providers, live model discovery, key entry, auth and billing mode, usage & limits, and the routing brain
- `/routing` — pick the models behind plan / execute / utility / chat, mode, baseline, quota guard and per-provider health
- `/clients` — connect ChatGPT or Claude (Desktop + Claude Code together) to this machine's Jevo
- `/keys` — generate and revoke Jevo API keys (`sk-jev-…`, shown once, stored hashed)
- `/logs` — every proxied request with phase, model, tokens, cache reads, cost, latency, reason; click a row for a detail page with the captured prompt and the routing-brain calls (state + verdict)
