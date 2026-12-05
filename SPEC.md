# PropellerHead — Maestro Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

Build **`PropellerHead`** (`openasocket/PropellerHead`), a 100% standalone, zero-dependency, **9-harness** AI agent plugin framework starring **`Decomp Danny`** (**Decomp Danny / Daniel** $\leftrightarrow$ **Decomp Dani / Daniella**).

`PropellerHead` delivers multi-harness portability across **`Claude Code`**, **`OpenAI Codex`**, **`GitHub Copilot CLI`**, **`Grok CLI`**, **`Antigravity CLI`**, **`Gemini CLI`**, **`Pi / Oh My Pi`**, **`OpenCode / Kilo Code`**, and **`Cursor`**, participating in the **13-Persona Crew Universe + dynamic N-persona drop-in registry** while owning **Forward Systems/Feature Decomposition (`Decomp`), Pre-Mortem Failure Modeling, and Reverse Post-Mortem Analysis (`Post-Mortem`)**.

---

## 2. Target Repository Layout

```text
PropellerHead/
├── AGENTS.md                           # <= 110 line core PropellerHead ruleset (matches skills/propellerhead/SKILL.md body)
├── CREW_PROTOCOL.md                    # 13-Persona Crew wire protocol, drop-in registry & 3-Tier Memory spec
├── INSTALL.md                          # Cross-platform 9-harness installer, flags & destination reference
├── LICENSE                             # MIT License
├── README.md                           # 8-section documentation, dual-adaptive hero/badges/seals, gates & FAQ
├── SPEC.md                             # This engineering specification
├── crew-persona.json                   # §4.5 self-describing drop-in persona descriptor + 9-harness installerTargets
├── package.json                        # Zero-dependency Node package ("name": "propellerhead", "version": "0.1.10", bin: propellerhead-sync)
├── plugin.json                         # Root plugin manifest (Antigravity / Grok; no hooks key)
├── gemini-extension.json               # Gemini CLI manifest (contextFileName: "AGENTS.md")
├── .claude-plugin/
│   ├── plugin.json                     # Claude Code plugin manifest (skills, agents, hooks/claude-hooks.json)
│   └── marketplace.json                # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                     # OpenAI Codex plugin manifest (no hooks key)
├── .crew/
│   └── sparks.example.yaml             # Starter Crew Spark (✦) delta-only automation recipes (INV-15)
├── .cursor-plugin/
│   ├── plugin.json                     # Cursor plugin manifest
│   └── marketplace.json                # Cursor marketplace descriptor
├── .github/
│   ├── copilot-instructions.md         # GitHub Copilot instructions
│   ├── plugin/plugin.json              # GitHub Copilot CLI plugin manifest (no hooks key)
│   └── workflows/ci.yml                # Cross-platform CI (ubuntu/macos/windows, contents: read)
├── .grok-plugin/
│   └── marketplace.json                # Grok CLI plugin manifest
├── .opencode/
│   └── plugins/propellerhead.mjs       # OpenCode & Kilo Code adapter
├── agents/
│   ├── propellerhead.md                # Native subagent definition (@propellerhead / Decomp Danny & Dani)
│   └── propellerhead-postmortem.md     # Read-only Post-Mortem Analysis & Pre-Mortem subagent
├── assets/
│   ├── app-icon.png                    # 512x512 app icon
│   ├── apple-touch-icon.png            # 180x180 Apple touch icon
│   ├── badge.png / badge-light.png / badge-dark.png
│   ├── badge-dani.png / badge-dani-light.png / badge-dani-dark.png
│   ├── badge.svg                       # Standalone SVG pill badge (468x28, viewBox 0 0 936 56)
│   ├── favicon.ico                     # Multi-resolution 16/32/48/64px icon
│   ├── hero.jpg / hero.png / hero-light.png / hero-dark.png
│   ├── icon-{16,32,64,128,256,512}.png
│   ├── logo.png / logo-dark.png / logo-dani.png / logo-dani-dark.png
│   ├── seal.png / seal-light.png / seal-dark.png
│   ├── seal-dani.png / seal-dani-light.png / seal-dani-dark.png
│   └── seal.svg                        # Standalone SVG verification seal (380x182, viewBox 0 0 660 316)
├── lib/
│   └── fs-safe.js                      # Symlink-refusal, bounded O_NOFOLLOW reads, strict JSON parse, atomic O_EXCL writes, safe copies
├── pi-extension/
│   ├── index.js                        # Pi & Oh My Pi TUI status bar & /propellerhead (/danny, /decomp) commands
│   └── package.json                    # Pi extension package manifest
├── rules/
│   └── propellerhead.mdc               # Cursor workspace rule file
├── skills/
│   ├── propellerhead/
│   │   ├── SKILL.md                    # Core Decomposition Ladder & Gates (disable-model-invocation: true)
│   │   └── agents/openai.yaml          # Codex policy (allow_implicit_invocation: false)
│   ├── propellerhead-decomp/
│   │   ├── SKILL.md                    # Branch 1 (Forward): Disjoint-file DAG slices + 6-field brief
│   │   └── agents/openai.yaml
│   ├── propellerhead-premortem/
│   │   ├── SKILL.md                    # Branch 2 (Pre-Mortem): Pre-code failure-mode & load/race hazard analysis
│   │   └── agents/openai.yaml
│   ├── propellerhead-postmortem/
│   │   ├── SKILL.md                    # Branch 3 (Reverse): 5-Whys, Fault-Tree post-mortem, symptom-trap ban & variants
│   │   └── agents/openai.yaml
│   ├── propellerhead-gain/
│   │   ├── SKILL.md                    # Local telemetry: DAG slices, symptom traps blocked, variant multiplier
│   │   └── agents/openai.yaml
│   └── propellerhead-memory/
│       ├── SKILL.md                    # Unified $CREW_CONFIG_DIR 3-Tier Memory Inspector
│       └── agents/openai.yaml
├── hooks/
│   ├── claude-hooks.json               # SessionStart, SubagentStart, UserPromptSubmit, PreToolUse
│   ├── cursor-hooks.json               # Cursor hooks v1 config (sessionStart, subagentStart, beforeSubmitPrompt, preToolUse)
│   ├── cursor-adapter.js               # Cursor stdin/stdout bridge (shell: false, exit code 2 fail-closed deny)
│   ├── activation.js                   # Standalone silent standby default, one-shot & /crew on|off coordinator
│   ├── lib.js                          # Level, persona (danny|dani), rules loader, token budget, guard telemetry helpers
│   ├── ensemble.js                     # 13-persona roster, Layer 2 detectHarness(), dynamic N-persona drop-in registry, lazy leader index
│   ├── decomp.js                       # .propellerhead.json store, DAG/6-field validator, causal-chain sanitizer, blast radius, VIBES TRACE reader
│   ├── memory.js                       # Unified $CREW_CONFIG_DIR 3-Tier Memory, Compartment Wall, Anti-Poisoning Gate, GRPO & Inspector
│   ├── tooling.js                      # Tri-state SlopTimize (st) & RustyGraphify policy resolver, persister & worktree probe
│   ├── guard.js                        # Fail-closed PreToolUse guard (VIBES .ai-audit/**, .crew.json, sibling stores, memory, secrets, unsafe shell/code)
│   ├── prompt.js                       # UserPromptSubmit: /propellerhead, /danny, /dani, /decomp, /crew, slice, invariant, persona, share, gain, memory
│   ├── session-start.js                # Injects rules, .propellerhead.json context, VIBES TRACE, memory digest & tooling policy (or standby 0 bytes)
│   └── subagent-start.js               # Injects active slice contract, invariants & context (skips utility/sibling subagents)
├── scripts/
│   ├── install-all.js                  # 1-command cross-platform installer/updater across all 9 agent harnesses + Crew registry
│   ├── antigravity-mode.js             # Reversible Antigravity 1x skills vs. 4x custom agents mode + GEMINI.md fenced rule block
│   ├── codex-config.js                 # Legacy Codex [features].multi_agent migration via Codex app-server
│   ├── cursor-sync.js                  # Cursor plugin/skills/agents/rules sync + idempotent hooks.json merge
│   └── build-assets.py                 # Pillow/SVG generator for light/dark hero, badges, seals & icons
└── test/
    ├── activation.test.js              # Standalone standby default, one-shot, /crew on|off, disable-model-invocation
    ├── antigravity-mode.test.js        # Antigravity 1x/4x flag parsing, dry-run, round-trip, symlink fail-closed, manifest sync
    ├── cursor.test.js                  # Cursor manifests, cursor-adapter.js exit-2 deny, Cursor sync & peer detection
    ├── graph-nav.test.js               # <=4-line lazy-load contract, tri-state tooling flags, ST_DISABLED=1 opt-out, .gitignore
    ├── hardening.test.js               # Symlink refusal, multiline TOML, SVG XML, Windows cmd, corrupt JSON isolation, opt-in --pull
    ├── hooks.test.js                   # DAG disjointness, 6-field brief, 13-persona & N-persona registry, 3-Tier Memory, fail-closed guards
    ├── installer-targets.test.js       # crew-persona.json 9-harness installerTargets, --harness/--harnesses filtering
    └── portable.test.js                # Manifest parity, AGENTS.md === skills/propellerhead/SKILL.md, zero local paths
```

---

## 3. Core Functional Requirements

### 3.1 Single-Owner Decomposition & Post-Mortem Store (`.propellerhead.json`) & 6-Field Briefs
- **`hooks/decomp.js`:**
  - Manages `.propellerhead.json` (shared in Git by default; `/propellerhead share off` moves it to `$XDG_CONFIG_HOME/propellerhead/projects/<repo>-<hash>.json`).
  - Supports `"persona": "danny" | "dani"` (toggled via `/propellerhead persona danny|dani` or `/danny persona dani`).
  - Validates **Forward DAG Slices (`validateDagSlices(slices)`)**:
    - Checks for cyclic dependencies (`dependsOn` DFS cycle detection), duplicate IDs, and missing dependencies.
    - Checks that parallel slices (same topological depth or no dependency path between them) have **100% disjoint `files` arrays**.
    - Rejects any overlap between `filesInScope` (`files`) and `filesOutOfScope` (`scopeOverlaps`).
    - Supports **6-field zero-assumption worker briefs** (`goal`, `filesInScope`, `filesOutOfScope`, `doneWhenCommand` exiting `0`, `budget`, `reviewer` with cross-model-family preference), per-worktree isolation (`CREW_PORT_BASE`, `CREW_DB_PATH`, `CREW_TMP_DIR`), and **`INV-LLM-07`** circuit breaker (auto-reslice `> 20 min` stuck or `3` failed review rounds).
  - Validates **Post-Mortem Causal Chains (`sanitizeCausalChains(chains)`)**:
    - Restricts failure classification tags to the closed enum: `['state-race', 'unvalidated-edge', 'partial-write', 'retry-storm', 'auth-bypass', 'schema-drift', 'budget-truncation', 'resource-leak', 'symptom-mask']`.
    - Requires every causal chain to specify `rootMechanism` and `symptomTrapRejected`.
  - Enforces multi-view censorship (`checkPropellerheadJson`): inspects raw, Unicode-normalized, JSON-unescaped, URL-decoded, and Base64-decoded views against secrets, URLs, internal hostnames, IPv4/IPv6 addresses, emails, and absolute local paths.

### 3.2 Integration with Crew Peers & `.ai-audit/` (VIBES)
- Reads `.neckbeard.json` `boundaries` and `architecture.flows` (`<fromModule>-><toModule>`) via `computeBlastRadius()` to compute **Upstream Entry Points** and **Downstream Blast-Radius Modules**.
- Reads `.rainmaker.json` `activeOutcome` and `cutline` (`checkCutlineCompliance()`) so forward DAG slices exclude out-of-cutline work.
- Appends out-of-scope systemic risks and sibling variant clusters (`< 4096` UTF-8 bytes, LF-only) to `.rainmaker-inbox.jsonl`.
- Reads and formats `.ai-audit/incidents/<ID>/incident.json` (`TRACE v1.0`) and `.ai-audit/manifest.json` (`EVOLVE`) when VIBES is present.

### 3.3 Standalone Standby Activation (`hooks/activation.js`)
- Standalone plugins default to **silent standby** (`0` bytes on `SessionStart`, ordinary prompts, utility subagents, and `PreToolUse`).
- Activates cleanly via one-shot (`/<persona> <prompt>` for that turn only), session enable (`/<persona> on|lite|full|paranoid`), whole-Crew relevance-gated mode (`/crew on|lite|full|paranoid`), or explicit environment opt-in (`CREW_ACTIVE_PERSONA`, `CREW_SOLO_PERSONA`, `CREW_ENABLED=1`, `CREW_EAGER_LOAD=1`, `PROPELLERHEAD_LEVEL`, `PROPELLERHEAD_AUTO_ACTIVATE=1`).

### 3.4 13-Persona Ensemble & Dynamic Drop-In Registry (`hooks/ensemble.js`)
- Canonical 13-persona priority roster (`headhoncho:10` .. `dealmaker:130`) merged with `$CREW_CONFIG_DIR/registry/personas/*.json` (default `$CREW_CONFIG_DIR` = `~/.config/crew`).
- Enforces anti-hijack invariants on registry descriptors: symlink refusal, `32 KiB` size cap, valid `id`, rejection of reserved platform IDs (`crew`, `ai-audit`, `maestro`, `all`, `coordinator`), strict `storeFile === "." + id + ".json"` (forbids `.crew.json`), non-core `pipelinePriority` clamped `>= 200`, and zero sensitive strings.
- Provides `< 1 ms` Layer 2 `detectHarness()` scoping and lazy leader-only roster emission (`shouldDeferSessionStart`) unless `CREW_EAGER_LOAD=1`.

### 3.5 Unified `$CREW_CONFIG_DIR` 3-Tier Memory & Enclave Wall (`hooks/memory.js`)
- Stores Tier 1 bounded buckets (`preferences <= 24`, `insights <= 40`, `learned-skills <= 20`, `dead-ends <= 32`), Tier 2 team memory (`canon-truth.json`, `causal-graph.jsonl`), and Tier 3 GRPO signals (`grpo-signals.jsonl`) under `$CREW_CONFIG_DIR` (`~/.config/crew`).
- Enforces **Hard Compliance Compartment Wall** (`enclaves/<enclave-id>/` for `cmmc`, `finsec`, `hipaa`), **Anti-Memory-Poisoning Gate** (blocks `<untrusted_*_data>` and `trustTier: "untrusted"` on `preferences`/`learned-skills`), 30-day anti-rut confidence decay, `< 4096B` LF-only JSONL envelopes, and human inspector commands (`inspect`, `pin`, `unpin`, `edit`, `forget`, `reset`).

### 3.6 Tooling Policy (`hooks/tooling.js`)
- Tri-state policy resolution (`auto|enabled|disabled`) for SlopTimize (`st`) and RustyGraphify graph navigation: CLI flag > `CREW_SLOPTIMIZE_MODE` / `CREW_GRAPH_NAVIGATION_MODE` (plus `ST_DISABLED=1`) > `$CREW_CONFIG_DIR/registry.json` > `$XDG_CONFIG_HOME/propellerhead/config.json` > `auto`.
- Validates binaries/worktree graph readiness before lazy-loading `$CREW_SLOPTIMIZE_PROMPT` / `$CREW_GRAPH_NAVIGATION_PROMPT`; skips cleanly with zero `st` prefixing when disabled or unavailable.

### 3.7 Fail-Closed Guards (`hooks/guard.js`) & Cursor Adapter (`hooks/cursor-adapter.js`)
- At `full` and `paranoid`: fails closed on **ALL** writes/mutations under `.ai-audit/**` (including `ln -s` and `fs.realpathSync` symlink traversal), read-only `.crew.json`, **ALL** sibling `.<peer>.json` stores (12 built-in + dynamic registry), `$CREW_CONFIG_DIR` memory poisoning/compartment leaks, invalid `.propellerhead.json` / `.rainmaker-inbox.jsonl`, high-confidence & multi-view decoded secrets, literal `GENERIC_SECRET` assignments (EL-04 active at both `full` and `paranoid`), `UNSAFE_SHELL`, and `UNSAFE_CODE`.
- Covers Claude (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`/`Bash`), Codex (`apply_patch`), Grok (`create_file`/`search_replace`/`run_terminal_command`), and Cursor (`hooks/cursor-adapter.js` with `shell: false` and fail-closed exit code `2` on denials).

### 3.8 Hardened Filesystem & Cross-Harness Installer (`lib/fs-safe.js`, `scripts/*.js`)
- `lib/fs-safe.js`: symlink refusal across targets, trees, and ancestors; bounded `O_NOFOLLOW` regular file reads; strict plain-object JSON parsing; atomic `O_EXCL` + `fsync` + `rename` writes with `.tmp` cleanup; regular-file tree/file copies.
- `scripts/install-all.js` (+ `antigravity-mode.js`, `codex-config.js`, `cursor-sync.js`): 9-harness sync, selective `--harness`/`--harnesses`, default Antigravity 1x `skills` mode, default `--no-pull` (opt-in `--pull` on clean `main` with `origin`), default duplicate skill pruning (`--mirror-skills` opt-in), and per-harness fault isolation.

---

## 4. Verification & Acceptance Criteria

1. `npm test` runs `node --test test/*.test.js` (`57` tests across `8` test files) with zero external dependencies on Node `>= 18` and 100% pass rate.
2. `AGENTS.md` and `skills/propellerhead/SKILL.md` body after YAML frontmatter are byte-for-byte identical (`<= 110` lines), with `## Graph Navigation & SlopTimize` `<= 4` lines, and solo empty `hooks/session-start.js` context `<= 1100` tokens.
3. All `skills/*/SKILL.md` declare `disable-model-invocation: true`, and all `skills/*/agents/openai.yaml` declare `allow_implicit_invocation: false`.
4. Zero local user paths (`/Users/...`, `/home/...`) or local workspace names in any tracked file.
5. `node scripts/install-all.js --dry-run --json` and `npm pack --dry-run` succeed cleanly in CI across Ubuntu, macOS, and Windows.
6. Persona, agent, and rule instructions (`AGENTS.md`, `skills/propellerhead/SKILL.md`, `agents/propellerhead.md`, `.github/copilot-instructions.md`, `rules/propellerhead.mdc`) enforce structured bulleted commit bodies + single-line `Crew:` trailers and explicit written Markdown release notes via `gh release create --notes`/`--notes-file` (never bare `--generate-notes`).
