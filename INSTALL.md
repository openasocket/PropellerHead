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

Equivalent npm / bin entry points (`package.json`):

```bash
npm run install:all
# or
npm run sync
# or (when linked/installed via npm bin)
propellerhead-sync
```

By default, the installer auto-discovers all installed local harnesses, syncs regular plugin files cleanly, registers PropellerHead's drop-in descriptor in the Crew registry, and persists standalone tooling integration preferences.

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

- `--antigravity-mode <skills|agents>`, `--antigravity-mode=<skills|agents>`, or `CREW_ANTIGRAVITY_MODE`
  - Accepted aliases: `skills`, `skill`, `1x`, `off`, `disabled`, `false`, `0` → `skills`; `agents`, `agent`, `custom`, `4x`, `on`, `enabled`, `true`, `1` → `agents`.
- `--antigravity-skills` — **1x `skills` mode (default)**: moves `agents/` → `agents.disabled/` inside the Antigravity plugin directory, strips `"agents"` from installed `plugin.json` and `.cursor-plugin/plugin.json`, and upserts the managed fenced block (`<!-- crew-antigravity-1x:start -->` ... `<!-- crew-antigravity-1x:end -->`) in `~/.gemini/GEMINI.md` (skipped when the Antigravity plugin directory is absent).
- `--antigravity-agents` — **4x custom `agents` mode**: restores `agents/` from `agents.disabled/`, restores `"agents": "./agents"` in both installed manifests, and removes the managed 1x block from `~/.gemini/GEMINI.md`.

### Standalone Skill Mirroring vs. Pruning (`--mirror-skills`)

- **Default behavior:** Duplicate standalone `propellerhead*` directories under `~/.codex/skills/` and `~/.grok/skills/` are **pruned by default** so Codex and Grok do not double-load skills already provided by the installed plugin bundle.
- `--mirror-skills` — Opt in to explicitly mirroring standalone skill directories into `~/.codex/skills/` and `~/.grok/skills/` alongside the plugin install.

### Tooling Integration (`st` & `crew-graph`)

- `--sloptimize[=auto|enabled|disabled]` / `--no-sloptimize` — Configure SlopTimize (`st`) token-savings integration.
- `--graph-nav[=auto|enabled|disabled]` / `--no-graph-nav` — Configure CrewGraph (`crew-graph`) graph-navigation mode.
- **Resolution precedence (`hooks/tooling.js`):**
  1. CLI flag (`--sloptimize` / `--no-sloptimize`, `--graph-nav` / `--no-graph-nav`)
  2. Environment overrides `CREW_SLOPTIMIZE_MODE` / `CREW_GRAPH_NAVIGATION_MODE` (plus `ST_DISABLED=1` forcing `sloptimize=disabled`)
  3. `$CREW_CONFIG_DIR/registry.json` (`executiveModel.toolingIntegration`)
  4. `$XDG_CONFIG_HOME/propellerhead/config.json` (`toolingIntegration`)
  5. `auto`
- **Prompt path overrides:** `$CREW_SLOPTIMIZE_PROMPT` (`sloptimize.md`) and `$CREW_GRAPH_NAVIGATION_PROMPT` (`graph-navigation.md`), falling back to registry or persisted config paths.

### Git Pull, Dry-Run & Output Modes

- `--no-pull` — **(default)** Skip pulling before syncing harnesses.
- `--pull` — Opt in to running `git pull --ff-only origin main --tags` before syncing; fast-forwards **only** when the repo is on a clean `main` branch with an `origin` remote (skips safely otherwise).
- `--dry-run` — Preview planned actions and target paths without creating directories or modifying files.
- `--json` — Emit a machine-readable JSON sync report.
- `-h`, `--help` — Print CLI usage and options.

```bash
node scripts/install-all.js --dry-run --json
```

## Install Destinations

| Target | ID | Destination Paths | Notes |
| --- | --- | --- | --- |
| Claude Code | `claude` | `~/.claude/plugins/marketplaces/propellerhead/`, `~/.claude/plugins/cache/propellerhead/propellerhead/<version>/`, `~/.claude/plugins/known_marketplaces.json`, `~/.claude/plugins/installed_plugins.json`, `~/.claude/settings.json` | Honors `$CLAUDE_CONFIG_DIR` |
| OpenAI Codex | `codex` | `~/.codex/plugins/cache/propellerhead/propellerhead/<version>/`, `~/.codex/config.toml` | Honors `$CODEX_HOME`; migrates legacy `[features].multi_agent` via `scripts/codex-config.js`; prunes `~/.codex/skills/propellerhead*` unless `--mirror-skills` |
| GitHub Copilot CLI | `copilot` | `~/.copilot/plugins/propellerhead/` | Honors `$COPILOT_HOME` |
| Grok CLI | `grok` | `~/.grok/installed-plugins/<propellerhead-dir>/`, `~/.grok/installed-plugins/registry.json`, `~/.grok/config.toml` | Prunes `~/.grok/skills/propellerhead*` unless `--mirror-skills` |
| Antigravity CLI | `antigravity` | `~/.gemini/config/plugins/propellerhead/`, `~/.gemini/GEMINI.md` | Defaults to 1x `skills` mode (`agents.disabled/`) |
| Gemini CLI | `gemini` | `~/.gemini/extensions/propellerhead/` | Syncs extension manifest & context |
| Pi / Oh My Pi | `pi` | `~/.pi/agent/extensions/` (via `pi install` / `omp install`) | Uses `./pi-extension/index.js` |
| OpenCode / Kilo Code | `opencode` | `~/.config/opencode/plugins/propellerhead.mjs` | Single-file ESM plugin entry |
| Cursor | `cursor` | `~/.cursor/plugins/propellerhead/`, `~/.cursor/skills/`, `~/.cursor/agents/`, `~/.cursor/rules/`, `~/.cursor/hooks.json` | Honors `$CURSOR_CONFIG_DIR`; idempotent hook merge via `scripts/cursor-sync.js` |
| **Crew Registry** | `crew` | `$CREW_CONFIG_DIR/registry/personas/propellerhead.json`, `$CREW_CONFIG_DIR/registry/presence.jsonl` | Strips `installerTargets` and `tooling` from drop-in JSON (for Rust `#[serde(deny_unknown_fields)]` compatibility); defaults `$CREW_CONFIG_DIR` to `~/.config/crew` |
| **Standalone Config** | `config` | `$XDG_CONFIG_HOME/propellerhead/config.json` | Defaults `$XDG_CONFIG_HOME` to `~/.config` (`~/.config/propellerhead/config.json`) |

Both `scripts/install-all.js` (`SYNC_ITEMS`) and `scripts/cursor-sync.js` sync `engine/` alongside `hooks/`, `lib/`, and `skills/`.

## Filesystem & Config Safety (`lib/fs-safe.js`)

- **Regular file copies only:** Creates zero symlinks; refuses any symlinked target, nested symlink in source/destination trees, or symlinked ancestor directory (`lstatSync` + `O_NOFOLLOW`).
- **Atomic writes & isolation:** Uses exclusive temp writes (`O_CREAT | O_EXCL | O_NOFOLLOW`) + `fsync` + `rename` with temp cleanup on failure, bounded file reads, and per-harness fault isolation so corrupt JSON or TOML in one harness never blocks other harnesses or mutates the corrupt file.

## Optional Local CLI Tooling Installer (`scripts/install-tools.js`)

PropellerHead **never** silently installs third-party tools during agent runs. Installing optional local analyzers is strictly opt-in:

```bash
node scripts/install-tools.js --check --json
node scripts/install-tools.js --dry-run --json
# or via package.json scripts:
npm run check:tools
npm run install:tools -- --category graph
```

- **Supported tools (7) by category:**
  - `graph`: `dependency-cruiser` (`depcruise`), `madge`, `crew-graph` (standalone pure-Rust 25-language graph engine at [`openasocket/crew-graph`](https://github.com/openasocket/crew-graph) producing `.crew/graph.json`, installed via SHA-256-verified GitHub Release binary into `$CREW_CONFIG_DIR/bin` / `~/.config/crew/bin` or `cargo install --git https://github.com/openasocket/crew-graph.git --locked crew-graph`; automatically defers to `crew-flashmob` when `$CREW_CONFIG_DIR/graph-owner.json` has `"owner": "crew-flashmob"` unless `--tools crew-graph` is passed), `ast-grep` (`sg`)
  - `rust`: `cargo-modules`, `cargo-bloat`
  - `diagram`: `d2`
- **CLI flags:** `--check` / `--list` (installed vs. missing status), `--dry-run` (preview install plan without mutating the system), `--category <graph|rust|diagram|all>`, `--tools <id[,id...]>`, `--platform <darwin|linux|win32>` (dry-run target override), `--no-sudo` (skip Linux root package managers and use user-space managers only), `--enclave` (block network release/git downloads), `--fail-fast`, `--json`.
- **Safety invariants:** Executes native package managers (`brew`, `apt-get`, `winget`, `scoop`, `npm`, `cargo`) using `shell: false` with strict `argv` arrays, scrubbed child environments, zero `curl | sh` or `wget | sh` pipes, and zero `Math.random()`.

- **Graph query CLI (`engine/graph-query.js`):** Build and query `.crew/graph.json` via `npm run graph:build` / `npm run graph:query` (`build`, `stats`, `deps`, `rdeps`, `blast-radius`, `cycles`, `symbol`), passing `--owner propellerhead --respect-owner` to `crew-graph` with read-only fallback for `.propellerhead-graph/graph.json` and `rustygraphify-out/graph.json` and deferral to `crew-flashmob graph refresh` when `crew-flashmob` owns the graph.
- **Crew Auto-Discovery (`"tooling"`), Offline Datasets & Observability Fencing**

- **`crew-persona.json` `"tooling"` discovery:** Declares strictly relative, repo-contained paths (`"engine": [...]`, `"graphTool": "crew-graph"`, `"toolInstaller": "scripts/install-tools.js"`, `"datasets": ["postmortems-danluu", "k8s-cloud-outages"]`, `"foundryBuiltins": []`). `scripts/install-all.js` validates these paths/identifiers fail-closed (rejecting traversal, absolute paths, and URLs) while stripping `tooling` and `installerTargets` from `$CREW_CONFIG_DIR/registry/personas/propellerhead.json`.
- **Offline SHA-256 datasets (`$CREW_CONFIG_DIR/datasets/`):** `engine/postmortem-corpus.js` queries SHA-256-verified offline corpora (`postmortems-danluu`, `k8s-cloud-outages`, synced via `crew datasets sync`) with `O_NOFOLLOW` containment, `--enclave` air-gapped operation, and a compact built-in 9-class fallback (`builtin-propellerhead-v1`).
- **Read-only observability fencing (`engine/observability-mcp.js`):** Provides read-only `sentry`, `otel`, and `loki` MCP recipes enforcing **`INV-16` env-var-only auth** (`SENTRY_AUTH_TOKEN`, `OTEL_TRACE_ENDPOINT`, `LOKI_URL`, plus optional scope/host/header env vars; zero inline credentials), `<untrusted_external_human_data source="...">` payload fencing (`<= 8 KiB` default / `16 KiB` hard cap), and fail-closed `--enclave` denial.
