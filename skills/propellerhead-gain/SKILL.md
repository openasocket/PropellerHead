---
name: propellerhead-gain
description: >
  Local decomposition and post-mortem analysis telemetry report for
  PropellerHead: forward DAG slices shipped, conflict-free parallel slice ratio,
  pre-mortem hazards mitigated, downstream symptom traps blocked, sibling
  variant multiplier, permanent invariants locked, and .ai-audit/ VIBES
  TRACE/EVOLVE telemetry. Use for /propellerhead-gain, "propellerhead stats",
  "danny stats", or "what has propellerhead caught".
disable-model-invocation: true
---

# PropellerHead Gain (`/propellerhead-gain`)

Show the project's local Systems Decomposition, Pre-Mortem, and Post-Mortem Analysis scoreboard. One-shot report; edits no application source files.

## Data Sources (100% Local, `.propellerhead.json` + VIBES)

1. **PropellerHead Store (`.propellerhead.json` or `~/.config/propellerhead/projects/`):**
   - Active persona (`Decomp Danny` vs. `Decomp Dani`), sharing status (`shared: true` in Git vs. `shared: false` local), active slice, and active invariant.
   - Forward Decomposition metrics: total `dagSlices`, parallel conflict-free depth layers, and module ownership coverage.
   - Pre-Mortem metrics: total `premortems` modeled and mitigated prior to coding.
   - Post-Mortem Analysis & Variant Multiplier metrics: total `causalChains` (`PM-*` / `IR-*`), `symptomTrapRejected` count, total sibling `variantsFound` across the codebase (`Variant Multiplier = total variants immunized / post-mortems analyzed`), and permanent `invariants` (`INV-*`) locked with regression tests.
2. **Crew Peer Stores & Intake Queue (`.neckbeard.json`, `.rainmaker.json`, `.rainmaker-inbox.jsonl`):**
   - Architecture flow coverage (`architecture.flows` upstream/downstream graph edges) and variant clusters deposited into `.rainmaker-inbox.jsonl`.
3. **VIBES Protocol (`.ai-audit/manifest.json`, `.ai-audit/annotations.jsonl`, `.ai-audit/incidents/`):**
   - When `.ai-audit/` is present, reports TRACE incident resolution counts, EVOLVE architectural decisions, and `PreToolUse` guard blocks (`guard-stats.json`).

## Execution

Run `node hooks/decomp.js --gain` from the `PropellerHead` plugin root (or inspect `.propellerhead.json` and `.ai-audit/` in the current workspace) and present:
- **Persona, Level & Sharing Mode** (`Decomp Danny` / `Decomp Dani`, `.propellerhead.json` shared vs. local)
- **Forward DAG Decomposition** (atomic slices defined, parallel conflict-free verification status, cutline alignment)
- **Pre-Mortem Defenses** (hazards modeled & mitigated at the named load)
- **Post-Mortem Analysis & Sibling Variant Multiplier** (root causes proven, symptom traps blocked, sibling variants eradicated per post-mortem, permanent invariants locked)
- **VIBES & Guard Health** (`.ai-audit/` TRACE incidents, EVOLVE decisions, `PreToolUse` censorship/tamper blocks)
