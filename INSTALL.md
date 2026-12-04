# Installing PropellerHead

Cross-platform installer & multi-harness sync for **PropellerHead (`Decomp Danny` / `Decomp Dani`)**.

## Prerequisites

- **Node.js `>= 18`** (`engines.node >= 18`)
- Optional: `git` (only needed when using `--pull` to fast-forward a clean repo clone before syncing)

## One-Command Install

Run from the repository root:

```bash
node scripts/install-all.js
```

Equivalent npm / bin entry points:

```bash
npm run install:all
# or
npm run sync
```

By default, the installer auto-discovers all installed local harnesses, syncs plugin files cleanly, registers PropellerHead's drop-in descriptor in the Crew registry, and persists standalone tooling integration preferences.

## CLI Options

### Selective Harness Targeting

- `--harness <id[,id...]>` / `--harnesses <id[,id...]>` (repeatable or comma-separated)
  Limit installation and updates to specific harness IDs.
  Allowed IDs: `claude`, `codex`, `copilot`, `grok`, `antigravity`, `gemini`, `pi`, `opencode`, `cursor`.

```bash
node scripts/install-all.js --harness claude
node scripts/install-all.js --harness cursor,copilot
node scripts/install-all.js --harnesses=pi,opencode
```

### Antigravity 1x vs. 4x Delegation Mode

- `--antigravity-mode=<skills|agents>` (or `CREW_ANTIGRAVITY_MODE`)
- `--antigravity-skills` — **1x skills mode (default)**: disables native custom plugin agents (`agents/` -> `agents.disabled/`) and syncs the managed 1x block into `~/.gemini/GEMINI.md` to avoid the 4x custom-agent quota multiplier.
- `--antigravity-agents` — **4x custom agents mode**: restores native `agents/` inside the Antigravity plugin directory and cleans the managed 1x block from `~/.gemini/GEMINI.md`.

### Standalone Skill Mirroring vs. Pruning (`--mirror-skills`)

- **Default behavior:** Duplicate standalone `propellerhead*` directories under `~/.codex/skills/` and `~/.grok/skills/` are **pruned by default** so Codex and Grok do not double-load skills already provided by the installed plugin bundle.
- `--mirror-skills` — Opt in to explicitly mirroring standalone skill directories into `~/.codex/skills/` and `~/.grok/skills/` alongside the plugin install.

### Tooling Integration (`st` & RustyGraphify)

- `--sloptimize[=auto|enabled|disabled]` / `--no-sloptimize` — Configure SlopTimize (`st`) token-savings integration (defaults to `CREW_SLOPTIMIZE_MODE` or `auto`).
- `--graph-nav[=auto|enabled|disabled]` / `--no-graph-nav` — Configure RustyGraphify graph-navigation mode (defaults to `CREW_GRAPH_NAVIGATION_MODE` or `auto`).

### Git Pull, Dry-Run & Output Modes

- `--pull` — Opt in to running `git pull --ff-only origin main --tags` on a clean working tree before syncing harnesses (git pull is opt-in via `--pull`).
- `--no-pull` — Explicitly skip pulling before syncing.
- `--dry-run` — Preview planned actions and target paths without creating directories or modifying files.
- `--json` — Emit a machine-readable JSON sync report.
- `-h`, `--help` — Print CLI usage and options.

```bash
node scripts/install-all.js --dry-run --json
```

## Install Destinations

| Target | ID | Destination Paths | Notes |
| --- | --- | --- | --- |
| Claude Code | `claude` | `~/.claude/plugins/marketplaces/propellerhead/`, `~/.claude/plugins/cache/propellerhead/propellerhead/<version>/`, `~/.claude/settings.json` | Honors `$CLAUDE_CONFIG_DIR` |
| OpenAI Codex | `codex` | `~/.codex/plugins/cache/propellerhead/propellerhead/<version>/`, `~/.codex/config.toml` | Honors `$CODEX_HOME`; prunes `~/.codex/skills/propellerhead*` unless `--mirror-skills` |
| GitHub Copilot CLI | `copilot` | `~/.copilot/plugins/propellerhead/` | Honors `$COPILOT_HOME` |
| Grok CLI | `grok` | `~/.grok/installed-plugins/<propellerhead-dir>/`, `~/.grok/installed-plugins/registry.json`, `~/.grok/config.toml` | Prunes `~/.grok/skills/propellerhead*` unless `--mirror-skills` |
| Antigravity CLI | `antigravity` | `~/.gemini/config/plugins/propellerhead/`, `~/.gemini/GEMINI.md` | Defaults to 1x `skills` mode (`agents.disabled/`) |
| Gemini CLI | `gemini` | `~/.gemini/extensions/propellerhead/` | Syncs extension manifest & context |
| Pi / Oh My Pi | `pi` | `~/.pi/agent/extensions/` (via `pi install` / `omp install`) | Uses `./pi-extension/index.js` |
| OpenCode / Kilo Code | `opencode` | `~/.config/opencode/plugins/propellerhead.mjs` | Single-file ESM plugin entry |
| Cursor | `cursor` | `~/.cursor/plugins/propellerhead/`, `~/.cursor/skills/`, `~/.cursor/agents/`, `~/.cursor/rules/`, `~/.cursor/hooks.json` | Honors `$CURSOR_CONFIG_DIR`; idempotent hook merge |
| **Crew Registry** | `crew` | `$CREW_CONFIG_DIR/registry/personas/propellerhead.json`, `$CREW_CONFIG_DIR/registry/presence.jsonl` | Strips `installerTargets` from drop-in JSON; defaults `$CREW_CONFIG_DIR` to `~/.crew` |
| **Standalone Config** | `config` | `$XDG_CONFIG_HOME/propellerhead/config.json` | Defaults `$XDG_CONFIG_HOME` to `~/.config` (`~/.config/propellerhead/config.json`) |
