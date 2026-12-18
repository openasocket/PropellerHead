---
name: propellerhead-postmortem
description: "Reverse post-mortem analysis: 5-Whys/fault-tree root cause, ban symptom patches, map sibling variants, lock invariants."
argument-hint: "[bug, failing test, or outage/finding-id]"
disable-model-invocation: true
---

# PropellerHead Post-Mortem Analysis (`/propellerhead-postmortem`)

Perform a deterministic **Reverse Decomposition (5-Whys + Fault-Tree Post-Mortem Analysis)** on any bug, test failure, production outage, `/neckbeard-audit` finding, or `.ai-audit/incidents/<ID>/incident.json` (`VIBES TRACE v1.0`) record. Never guess ("might be timing") and never allow a downstream symptom patch.

## Post-Mortem Analysis Protocol

1. **Ingest Failure & Topology Evidence:**
   - Read the failing code path, stack trace, test output, and `.ai-audit/incidents/` (`TRACE v1.0`) if VIBES is active in the workspace.
   - Read `.neckbeard.json` `boundaries` and `architecture.flows` (`<fromModule>-><toModule>`) to trace every upstream caller (`Upstream Entry Points`) and downstream consumer (`Downstream Blast-Radius Modules`).
2. **Reconstruct the Deterministic Causal Timeline (`Root-Proven` Gate):**
   - **$T_0$ (Trigger / Ingress):** Exact input, command, or event that entered the boundary.
   - **Divergence Point (`rootMechanism`):** The exact file, function, and state transition where actual state first diverged from the structural invariant.
   - **Downstream Symptom (`symptom`):** Where the bad state eventually crashed, rendered blank, or failed an assertion.
   - Classify the failure using the closed enum: `state-race`, `unvalidated-edge`, `partial-write`, `retry-storm`, `auth-bypass`, `schema-drift`, `budget-truncation`, `resource-leak`, or `symptom-mask`.
3. **Explicitly Name & Ban the Symptom Trap (`symptomTrapRejected`):**
   - State the exact lazy downstream patch that must **not** be written (e.g., *"Do not wrap `render()` in a `try/catch` or add an optional-chaining `?.` guard at the crash site while leaving the unescaped upstream template literal intact"*).
4. **Full Repository Sibling Variant Search (`Immunized` Gate):**
   - Search every module connected via `architecture.flows` for sibling instances of the same structural pattern (`variantsFound`).
   - Cross-file caller/reachability sweeps (skip 1-file/non-code/grep or `CREW_GRAPH_NAVIGATION_MODE=disabled`): check `command -v crew-graph` first; if `.crew/graph.json` missing on a code repo, bootstrap (`crew-flashmob graph build` if `$CREW_CONFIG_DIR/graph-owner.json` sets `owner:"crew-flashmob"`, else `crew-graph build --json --owner propellerhead --respect-owner`) & load `graph-navigation.md` (`$CREW_GRAPH_NAVIGATION_PROMPT`/`executiveModel.graphNavigationPromptPath` in `$CREW_CONFIG_DIR/registry.json`); if missing/disabled/failed on code, emit `GRAPH-ABSENT: reason=<...>` in COVERAGE/reports—never rely on graph edges alone to rule out copy-pasted sibling variants.
   - If out-of-scope variant clusters exist in other subsystems, append a censored `"kind": "variant-cluster"` record to `.rainmaker-inbox.jsonl`.
5. **Verify Multi-File Refactor Invariants (When Failures Follow Symbol Relocations or Module Splits):**
   - Require every multi-file refactor brief and post-mortem fix spec to specify upfront:
     1. Backward-compatible package-root re-export aliases (`__init__.py` / `index.*`) for relocated symbols;
     2. An explicit circular-import avoidance strategy (e.g., `if TYPE_CHECKING:` guards or dependency inversion) before code edits begin;
     3. The repository-native import style convention (absolute vs. relative imports consistent with sibling modules).
6. **Lock the Permanent Invariant & Emit Spec for `NeckBeard`:**
   - Record the post-mortem causal chain (`PM-<NN>` or `IR-<NN>`) and permanent invariant (`INV-<NN>`) with its regression `testFile` in `.propellerhead.json`.
   - Emit `[PROPELLERHEAD-SPEC id=<id> mode=postmortem slices=<N> invariant=<INV-id>]` specifying the one root fix and the hostile-input regression test that fails if the invariant is removed.

## On-Demand CLI Tools
- Repo-wide sibling variant scan: `node engine/variant-scan.js --pattern "<pattern>" --json`
- Historical outage precedents (enclave-safe): `node engine/postmortem-corpus.js --query "<symptom>" --enclave --json`
- Read-only telemetry fencing (`INV-16`): `node engine/observability-mcp.js fence --source <sentry|otel|loki> --file <path> --json`
