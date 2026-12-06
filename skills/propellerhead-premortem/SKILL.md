---
name: propellerhead-premortem
description: "Pre-mortem failure modeling: stress-test designs at target load for races, partial writes, and drift; lock invariants."
argument-hint: "[module, boundary, or slice-id]"
disable-model-invocation: true
---

# PropellerHead Pre-Mortem Failure Modeling (`/propellerhead-premortem`)

Assume the proposed feature or architectural change ships today and triggers a **P0 production incident tomorrow** at the `.neckbeard.json` `load` / `boundaryLoad` target. Work backward from that hypothetical outage to harden the specification before `NeckBeard` (`Ashy Larry / Lari`) writes code.

## Pre-Mortem Protocol

1. **Anchor on the Named Load & Trust Boundary:**
   - Read `.neckbeard.json` for `load`, `boundaryLoad`, `boundaries` (`[ext]` / `[int]`), and `architecture.flows`.
   - Read `.propellerhead.json` for `dagSlices`, `premortems`, and `invariants`.
2. **Sweep the 9 Canonical Failure Classes:**
   Evaluate the target modules and directed edges (`<fromModule>-><toModule>`) against the closed classification enum:
   - `state-race`: Check-then-write race, concurrent file/DB clobber, or parallel worktree port/DB/temp collisions across concurrent workers.
   - `unvalidated-edge`: Untrusted ingress (`http-in`, `cli-in`, `webhook-in`, model output) crossing into `[int]` sinks without schema/allow-list parsing.
   - `partial-write`: Non-atomic multi-step write or crash mid-flush leaving corrupt JSON/DB state.
   - `retry-storm`: Unbounded retry, missing backoff, non-idempotent mutation amplified under load, or runaway agent review loops without a circuit breaker.
   - `auth-bypass`: Missing object-level authorization or fail-open catch block.
   - `schema-drift`: Upstream producer and downstream consumer disagreeing on fields, enums, or escaping.
   - `budget-truncation`: Fixed buffer, token, or character limit (`CONTEXT_BUDGET`, `MAX_INPUT`) silently slicing off critical tail fields.
   - `resource-leak`: Unbounded array/map growth, unclosed file descriptor, zombie child process, or orphaned dev server holding shared ports/temp files.
   - `symptom-mask`: Empty `catch {}` or fallback default hiding a broken invariant until data corruption spreads.
3. **Audit Worktree Resource Isolation (Ports, Databases & Temp Paths):**
   - Parallel git worktrees isolate **files**, NOT network ports, databases, or temp directories — concurrent workers silently collide on default dev ports (`:1420`, `:3000`, `:5173`), lock shared SQLite/DB files, or clobber shared temp artifacts.
   - Whenever parallel slices run dev servers, tests, or DB migrations, **require** per-worktree isolation via:
     - `CREW_PORT_BASE` (non-overlapping port block per worktree slot, e.g., `15000 + slot * 20`)
     - `CREW_DB_PATH` (isolated database file/schema per worktree)
     - `CREW_TMP_DIR` (isolated temp directory per worktree)
   - Flag any hardcoded port, shared DB path, or unisolated `/tmp` path in parallel slices as a blocking `state-race` pre-mortem hazard (`PRE-<NN>`) before coding begins.
4. **Verify Bounded Execution & Circuit Breakers (`INV-LLM-07`):**
   - Stress-test slice granularity before launch: every slice must have a self-contained 6-field brief (`goal`, `filesInScope`, `filesOutOfScope`, `doneWhenCommand` exiting `0`, `budget`, `reviewer` with cross-model-family preference when `>= 2` families exist) small enough to complete well under `20 min`.
   - Attach the `INV-LLM-07` guard: any slice stuck **`> 20 min`** without verified progress or failing **`3` review rounds** MUST be stopped and re-decomposed into smaller atomic slices before relaunching once (escalate 1 `[CREW-PUSHBACK]` if still blocked).
5. **Scan Sibling Modules Across `architecture.flows` (`Immunized` Gate):**
   - For every hazard identified, check all connected upstream and downstream modules in `architecture.flows` for the same structural vulnerability.
6. **Persist Pre-Mortem & Guard Invariant:**
   - Record each hazard (`id: "PRE-<NN>"`, `boundary`, `classification`, `hazard`, `mitigation`) and its guard invariant (`INV-<NN>`) in `.propellerhead.json`.
   - Append any out-of-scope systemic risks discovered during the sweep to `.rainmaker-inbox.jsonl` for Value Val (`RainMaker`) to triage.
   - End with the causal chain / DAG, symptom traps rejected, and invariant required.

## On-Demand CLI Tools
- Historical outage precedents (enclave-safe): `node engine/postmortem-corpus.js --query "<pattern>" --enclave --json`
- Temporal coupling & boundary hotspots: `node engine/arch-audit.js --git-coupling --json`
- Symptom-trap & PRE-03 hazard scan: `node engine/variant-scan.js --symptom-traps --json`
