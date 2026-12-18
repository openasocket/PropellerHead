---
name: propellerhead-decomp
description: "Forward decomposition: slice features into an acyclic dependency DAG with disjoint file ownership and pre-mortem guards."
argument-hint: "[task-id or requirement description]"
disable-model-invocation: true
---

# PropellerHead Forward Decomposition (`/propellerhead-decomp`)

Decompose a feature request, architectural change, or `RainMaker` (`Value Val`) approved outcome into an ordered **Dependency DAG of Atomic Slices** before implementation starts.

## Forward Decomposition Protocol

1. **Read Peer & Project State First:**
   - Read `.rainmaker.json` (when present) for `activeOutcome` and `cutline`. Reject or strip any slice that crosses below Value Val's `cutline`.
   - Read `.neckbeard.json` (when present) for `boundaries` (`external` & `internal`) and `architecture` (`modules` & `flows` `<fromModule>-><toModule>`).
   - Read `.propellerhead.json` for active `invariants` and prior `dagSlices`.
2. **Compute Upstream Entry Points & Downstream Blast Radius:**
   - Trace the directed flow from external ingress (`[ext]`) through internal modules (`architecture.flows`) to persistence/execution sinks (`[int]`).
   - Partition work along module seams so each slice owns a coherent module contract.
   - Cross-file flow/blast-radius lookups (skip 1-file/non-code/grep or `CREW_GRAPH_NAVIGATION_MODE=disabled`): check `command -v crew-graph` first; if `.crew/graph.json` missing on a code repo, bootstrap (`crew-flashmob graph build` if `$CREW_CONFIG_DIR/graph-owner.json` sets `owner:"crew-flashmob"`, else `crew-graph build --json --owner propellerhead --respect-owner`) & load `graph-navigation.md` (`$CREW_GRAPH_NAVIGATION_PROMPT`/`executiveModel.graphNavigationPromptPath` in `$CREW_CONFIG_DIR/registry.json`); if missing/disabled/failed on code, emit `GRAPH-ABSENT: reason=<...>` in COVERAGE/reports.
3. **Enforce the `Atomic` Gate & 6-Field Zero-Assumption Worker Brief (*Context Is Passed, Never Assumed*):**
   - Never assume a spawned worker or subagent inherits ambient thread history. Every atomic DAG slice must define its DAG topology metadata (`sliceId`, `parentTaskId`, `owner`, `module`, `dependsOn`, `contract`) **and** all **6 mandatory zero-assumption brief fields**:
     - `goal`: Single crisp outcome the worker owns.
     - `filesInScope` (also mirrored to `files`): Explicit array of repo-relative file paths this slice has write ownership over.
     - `filesOutOfScope`: Explicit array of forbidden repo-relative files/directories that this worker MUST NOT touch to prevent cross-slice or cross-boundary drift (must have zero overlap with `filesInScope`).
     - `doneWhenCommand`: Exact executable verification command that MUST exit `0` inside the worker's isolated worktree (verified with pasted verbatim output, never prose claims).
     - `budget`: Explicit token / USD / wall-clock budget cap for the slice (e.g., `$1.50 / 20m`).
     - `reviewer`: Target verifier persona (`neckbeard-reviewer`, `edgelord`, `hipster-verifier`, etc.) — **preferring a cross-model-family verifier** (a different model family than the builder) whenever `>= 2` model families are available so shared single-model blind spots get caught.
   - **Disjoint Parallelism Rule:** Any two slices at the same topological depth (or with no directed dependency path between them) **must have 100% disjoint `files` arrays** (`filesInScope`) so parallel Claude Agent Team workers, Maestro worktrees, or subagents never create merge conflicts.
4. **Enforce Worktree Port, DB & Temp Isolation (Parallel Execution Safety):**
   - Parallel git worktrees isolate files, **not** network ports, databases, or shared temp paths — concurrent workers silently collide on `:1420`/`:3000` or corrupt shared SQLite/DB files.
   - Whenever parallel slices run dev servers, integration/E2E tests, or DB migrations, explicitly require per-worktree isolation env vars in the slice brief and `doneWhenCommand`:
     - `CREW_PORT_BASE` (non-overlapping port block per worktree slot, e.g., `15000 + slot * 20`)
     - `CREW_DB_PATH` (dedicated per-worktree SQLite/DB path or isolated schema)
     - `CREW_TMP_DIR` (dedicated per-worktree temp directory)
   - Workers start Supervised; autonomous write/exec permissions unlock only inside an isolated git worktree (`INV-LLM-06`), never directly on the primary checkout.
5. **Enforce Stuck-Thread Auto-Reslice & Max-3-Round Cap (`INV-LLM-07`):**
   - Any slice stuck with zero verified progress for **`> 20 min`** (`stuckTimeoutSecs = 1200`) OR failing **`3` builder↔reviewer review rounds** MUST be **stopped immediately** and **re-decomposed into smaller atomic slices** (tighter `filesInScope`, explicit `filesOutOfScope`, narrower `doneWhenCommand`) before relaunching once.
   - Keep already-verified sibling slices frozen (read-only) while re-running only the offending slice and its boundary gates. If a re-sliced thread still stalls or breaches 3 rounds, escalate 1 crisp `[CREW-PUSHBACK]` card instead of looping blindly.
6. **Attach Pre-Mortem Guard & Persist to `.propellerhead.json`:**
   - Attach at least one structural invariant (`INV-<NN>`) and pre-mortem hazard check (`PRE-<NN>`) to the DAG.
   - Persist `activeSlice`, `activeInvariant`, and `dagSlices` to `.propellerhead.json` (strictly censored against secrets, URLs, hostnames, IPs, and absolute local paths).
7. **Emit the Crew Wire Handoff Envelope:**
   - End with the `[PROPELLERHEAD-SPEC ...]` block containing the 6-field brief per slice, worktree isolation env vars when parallel execution runs servers/tests/migrations, and mandatory footer:

```text
[PROPELLERHEAD-SPEC id=<task-id> mode=forward slices=<N> invariant=<INV-id>]
Slice 1 [dependsOn: none]:
  goal: <1 crisp outcome>
  filesInScope: <repo-relative paths>
  filesOutOfScope: <explicit forbidden paths>
  doneWhenCommand: <exact executable command exiting 0>
  budget: <token/USD/time cap>
  reviewer: <verifier persona — cross-model-family preferred when >= 2 families available>
  worktreeIsolation: CREW_PORT_BASE, CREW_DB_PATH, CREW_TMP_DIR (required when running servers/tests/DB migrations)
  contract: <exported symbol/schema/test invariant>
Slice 2 [dependsOn: SLICE-1]:
  ...
Pre-Mortem Hazard: <top failure mode at named load (incl. port/DB collisions) and mitigation>
Circuit Breaker (INV-LLM-07): Stop and re-slice smaller if stuck > 20 min or after 3 failed review rounds.

Causal chain / DAG: <SLICE-1 -> SLICE-2 -> ...>
Symptom traps rejected: <lazy monolith, ambient context assumption, or shortcut rejected>
Invariant required: <permanent rule that must hold across all slices>
```

## On-Demand CLI Tools
- Architecture & git-coupling audit: `node engine/arch-audit.js --slices .propellerhead.json --git-coupling --json`
- Slice disjointness & FlashMob brief verify: `node engine/slice-verify.js --emit-flashmob --json`
- Mermaid/D2 diagram lint: `node engine/diagram-lint.js <file> --json`
