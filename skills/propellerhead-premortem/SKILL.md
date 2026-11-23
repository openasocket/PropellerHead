---
name: propellerhead-premortem
description: >
  Branch 2 (Pre-Mortem Failure Modeling): Stress-test a design, feature slice,
  or pending change before coding by assuming it causes a P0 outage tomorrow at
  the .neckbeard.json load target. Identifies state races, partial writes,
  truncation budgets, retry storms, and schema drift, and locks guard invariants
  in .propellerhead.json. Use for /propellerhead-premortem, "run a pre-mortem",
  "what could go wrong at load", or "stress-test this design".
argument-hint: "[module, boundary, or slice-id]"
---

# PropellerHead Pre-Mortem Failure Modeling (`/propellerhead-premortem`)

Assume the proposed feature or architectural change ships today and triggers a **P0 production incident tomorrow** at the `.neckbeard.json` `load` / `boundaryLoad` target. Work backward from that hypothetical outage to harden the specification before `NeckBeard` (`Ashy Larry / Lari`) writes code.

## Pre-Mortem Protocol

1. **Anchor on the Named Load & Trust Boundary:**
   - Read `.neckbeard.json` for `load`, `boundaryLoad`, `boundaries` (`[ext]` / `[int]`), and `architecture.flows`.
   - Read `.propellerhead.json` for `dagSlices`, `premortems`, and `invariants`.
2. **Sweep the 9 Canonical Failure Classes:**
   Evaluate the target modules and directed edges (`<fromModule>-><toModule>`) against the closed classification enum:
   - `state-race`: Check-then-write race, concurrent file/DB clobber across parallel agents or worktrees.
   - `unvalidated-edge`: Untrusted ingress (`http-in`, `cli-in`, `webhook-in`, model output) crossing into `[int]` sinks without schema/allow-list parsing.
   - `partial-write`: Non-atomic multi-step write or crash mid-flush leaving corrupt JSON/DB state.
   - `retry-storm`: Unbounded retry, missing backoff, or non-idempotent mutation amplified under load.
   - `auth-bypass`: Missing object-level authorization or fail-open catch block.
   - `schema-drift`: Upstream producer and downstream consumer disagreeing on fields, enums, or escaping.
   - `budget-truncation`: Fixed buffer, token, or character limit (`MAP_BUDGET`, `MAX_INPUT`) silently slicing off critical tail fields.
   - `resource-leak`: Unbounded array/map growth, unclosed file descriptor, or zombie child process.
   - `symptom-mask`: Empty `catch {}` or fallback default hiding a broken invariant until data corruption spreads.
3. **Scan Sibling Modules Across `architecture.flows` (`Immunized` Gate):**
   - For every hazard identified, check all connected upstream and downstream modules in `architecture.flows` for the same structural vulnerability.
4. **Persist Pre-Mortem & Guard Invariant:**
   - Record each hazard (`id: "PRE-<NN>"`, `boundary`, `classification`, `hazard`, `mitigation`) and its guard invariant (`INV-<NN>`) in `.propellerhead.json`.
   - Append any out-of-scope systemic risks discovered during the sweep to `.rainmaker-inbox.jsonl` for Value Val (`RainMaker`) to triage.
   - End with the causal chain / DAG, symptom traps rejected, and invariant required.
