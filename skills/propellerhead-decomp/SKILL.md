---
name: propellerhead-decomp
description: >
  Branch 1 (Forward Decomposition): Decompose any feature, system change, or
  RainMaker outcome into an ordered Dependency DAG of Atomic Slices with
  100% disjoint file ownership across parallel depth levels, explicit input/output
  contracts, and pre-mortem guard invariants. Use for /propellerhead-decomp,
  "decompose this feature", "slice this into a DAG", or "plan parallel agent
  slices".
argument-hint: "[task-id or requirement description]"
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
3. **Enforce the `Atomic` Gate (Zero Parallel File Collisions):**
   - Every slice must define:
     - `sliceId`: Deterministic ID (`SLICE-1`, `SLICE-2`, ...)
     - `parentTaskId`: Linked task or outcome ID (e.g., `VAL-01`)
     - `owner`: Target Crew agent or subagent role (`neckbeard`, `hipster`, `edgelord`, `propellerhead`)
     - `module`: Module name from `architecture.modules`
     - `files`: Explicit array of repo-relative file paths
     - `dependsOn`: Array of upstream `sliceId`s that must land first
     - `contract`: Exact exported functions, schema, CLI flag, or test invariant required
   - **Disjoint Parallelism Rule:** Any two slices at the same topological depth (or with no directed dependency path between them) **must have 100% disjoint `files` arrays** so parallel Claude Agent Team workers, Maestro worktrees, or subagents never create merge conflicts.
4. **Attach Pre-Mortem Guard & Persist to `.propellerhead.json`:**
   - Attach at least one structural invariant (`INV-<NN>`) and pre-mortem hazard check (`PRE-<NN>`) to the DAG.
   - Persist `activeSlice`, `activeInvariant`, and `dagSlices` to `.propellerhead.json` (strictly censored against secrets, URLs, hostnames, IPs, and absolute local paths).
5. **Emit the Crew Wire Handoff Envelope:**
   - End with the `[PROPELLERHEAD-SPEC ...]` block and mandatory footer:

```text
[PROPELLERHEAD-SPEC id=<task-id> mode=forward slices=<N> invariant=<INV-id>]
Slice 1 (<files>): <contract> [dependsOn: none]
Slice 2 (<files>): <contract> [dependsOn: SLICE-1]
Pre-Mortem Hazard: <top failure mode at named load and mitigation>

Causal chain / DAG: <SLICE-1 -> SLICE-2 -> ...>
Symptom traps rejected: <lazy monolith or shortcut rejected>
Invariant required: <permanent rule that must hold across all slices>
```
