# PropellerHead — Maestro Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

Build **`PropellerHead`** (`openasocket/PropellerHead`), a 100% standalone, zero-dependency, 8-harness AI agent plugin framework starring **`Decomp Danny`** (**Decomp Danny / Daniel** $\leftrightarrow$ **Decomp Dani / Daniella**).

`PropellerHead` shares the multi-harness portability architecture of `NeckBeard` (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`) while owning **Forward Systems/Feature Decomposition (`Decomp`), Pre-Mortem Failure Modeling, and Reverse Post-Mortem Analysis (`Post-Mortem`)**.

---

## 2. Target Repository Layout

```text
PropellerHead/
├── AGENTS.md                           # <= 110 line core PropellerHead ruleset (matches skills/propellerhead/SKILL.md body)
├── README.md                           # Documentation, hero badge, 3 branches, 3 gates, install guide
├── SPEC.md                             # This Maestro build specification
├── CREW_PROTOCOL.md                    # 5-Character Crew wire protocol & state/memory specification
├── assets/
│   └── hero.jpg                        # PropellerHead Decomp Danny hero character badge
├── package.json                        # Zero-dependency Node package ("name": "propellerhead", "version": "0.1.7")
├── plugin.json                         # Root plugin manifest
├── gemini-extension.json               # Gemini CLI manifest
├── .claude-plugin/
│   ├── plugin.json                     # Claude Code plugin manifest (skills, agents, hooks)
│   └── marketplace.json                # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                     # OpenAI Codex plugin manifest
├── .github/
│   ├── copilot-instructions.md         # GitHub Copilot instructions
│   └── plugin/plugin.json              # GitHub Copilot CLI plugin manifest
├── .grok-plugin/
│   └── marketplace.json                # Grok CLI plugin manifest
├── .opencode/
│   └── plugins/propellerhead.mjs       # OpenCode & Kilo Code adapter
├── pi-extension/
│   └── index.js                        # Pi & Oh My Pi TUI status bar & /propellerhead (/danny, /decomp) commands
├── agents/
│   ├── propellerhead.md                # Native subagent definition (@propellerhead / Decomp Danny & Dani)
│   └── propellerhead-postmortem.md     # Read-only Post-Mortem Analysis & Pre-Mortem subagent
├── skills/
│   ├── plugin.json
│   ├── propellerhead/SKILL.md          # Core Decomposition Ladder & 3 Gates (Atomic, Root-Proven, Immunized)
│   ├── propellerhead-decomp/SKILL.md   # Branch 1 (Forward): Feature/system -> disjoint-file DAG slices for parallel agents
│   ├── propellerhead-premortem/SKILL.md# Branch 2 (Pre-Mortem): Pre-code failure-mode & load/race hazard analysis
│   ├── propellerhead-postmortem/SKILL.md# Branch 3 (Reverse): 5-Whys, Fault-Tree post-mortem analysis, symptom-trap ban & variants
│   └── propellerhead-gain/SKILL.md     # Local telemetry: DAG slices shipped, symptom traps blocked, variant multiplier
├── hooks/
│   ├── claude-hooks.json               # SessionStart, SubagentStart, UserPromptSubmit, PreToolUse
│   ├── lib.js                          # Level, persona (danny|dani), rules loader, telemetry helpers
│   ├── decomp.js                       # .propellerhead.json reader/writer, DAG conflict checker, causal-chain & invariant store
│   ├── guard.js                        # PreToolUse guard: blocks secrets, uncensored .propellerhead.json writes, and .ai-audit tamper
│   ├── prompt.js                       # UserPromptSubmit: /propellerhead, /danny, /decomp, slice, invariant, persona, share, crew
│   ├── session-start.js                # Injects PropellerHead rules + active invariants/slices + Crew peer summary
│   └── subagent-start.js               # Injects active slice contract, banned symptom traps, and invariants into child subagents
├── scripts/
│   └── install-all.js                  # 1-command cross-platform installer/updater across all 8 agent harnesses
└── test/
    ├── hooks.test.js                   # Unit tests for DAG slice disjointness, causal chain sanitization, censorship, Crew interop
    └── portable.test.js                # Parity tests for manifests, AGENTS.md === skills/propellerhead/SKILL.md, forbidden terms
```

---

## 3. Core Functional Requirements for Maestro Implementation

### 3.1 Single-Owner Decomposition & Post-Mortem Store (`.propellerhead.json`)
- **`hooks/decomp.js`:**
  - Manages `.propellerhead.json` (shared in Git by default; `/propellerhead share off` moves it to `~/.config/propellerhead/projects/<repo>-<hash>.json`).
  - Supports `"persona": "danny" | "dani"` (toggled via `/propellerhead persona danny|dani` or `/danny persona dani`).
  - Validates **Forward DAG Slices (`validateDagSlices(slices)`)**:
    - Checks for cyclic dependencies (`dependsOn` cycle detection).
    - Checks that parallel slices (slices at the same topological depth with no dependency edge between them) have **100% disjoint `files` arrays** so parallel Claude Agent Team teammates or worker subagents never collide on the same file.
  - Validates **Post-Mortem Causal Chains (`sanitizeCausalChains(chains)`)**:
    - Restricts failure classification tags to a closed enum: `['state-race', 'unvalidated-edge', 'partial-write', 'retry-storm', 'auth-bypass', 'schema-drift', 'budget-truncation', 'resource-leak', 'symptom-mask']`.
    - Requires every causal chain to specify `rootMechanism` and `symptomTrapRejected` (preventing symptom-only patches).
  - Enforces strict censorship (`checkPropellerheadJson`): strips and blocks any secrets, URLs, internal hostnames, IPv4/IPv6 addresses, emails, or absolute local paths.

### 3.2 Integration with `.neckbeard.json`, `.rainmaker.json`, and `.ai-audit/` (VIBES)
- Reads `.neckbeard.json` `boundaries` and `architecture.flows` (`<fromModule>-><toModule>`) to automatically compute **Upstream Entry Points** and **Downstream Blast-Radius Modules** for any file or module being decomposed or diagnosed.
- Reads `.rainmaker.json` `activeOutcome` and `cutline` to ensure no forward DAG slice includes files or features below Value Val's cutline.
- Appends out-of-scope systemic risks and sibling variant clusters to `.rainmaker-inbox.jsonl`.
- Reads and formats `.ai-audit/incidents/<ID>/incident.json` (`TRACE v1.0`) when VIBES is present in the workspace.

---

## 4. Verification & Acceptance Criteria

1. `npm test` runs `node --test test/*.test.js` with zero external dependencies and 100% pass rate.
2. `AGENTS.md` and `skills/propellerhead/SKILL.md` body after YAML frontmatter are identical (`<= 110` lines).
3. Zero local paths (`/Users/...`, `/home/...`) in any tracked file.
